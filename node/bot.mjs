// Harbor Theta Options — live bot for predicted-options-all-week-01.
//
// Strategy in one paragraph: MPPM(gamma=10) punishes variance hard, so this bot
// spends a small, fixed premium budget (default 2.4% of equity, hard cap 3%)
// on a diversified basket of LONG options only — maximum loss is the premium
// paid, never a naked short. The basket is 12 legs: BTC and ETH, two expiries
// each (the farthest listed monthly, ~32 days out, to keep theta bleed low,
// plus a nearer weekly), near-ATM calls and puts at both expiries plus
// far-expiry wings about 8% out of the
// money. Legs are entered once and then left alone (no churn, no rebalancing
// into fees); the only exits are a one-time half profit-take at 2x premium and
// a salvage sale if a leg decays to 25% of what was paid. Twelve opening fills
// clear the >=10 window-fill gate with margin, all asset_class "option".
//
// Venue choice: Deribit USDC options only. US listed options need an external
// OCC quote feed (predicted.gg serves no quotes); the public delayed-quote
// sources checked at build time (Cboe CDN, Yahoo, Nasdaq) were blocked or
// unauthenticated from this machine, and inventing REFERENCE_PRICES would be
// sizing real orders off made-up numbers. Deribit's public ticker/instrument
// API needs no key and is verifiable, so the basket trades there.
//
// Environment:
//   AGENT_FILE        path to agent.json holding api_key (outside the repo)
//   CT_API_KEY        alternative: the agent key directly
//   COMMIT8           first 8 hex chars of the submitted commit SHA
//                     (RACE_COMMIT8 also accepted)
//   STATE_FILE        persistent state path (default: state.json next to bot)
//   DRY_RUN=1         print the plan, send no orders, persist nothing
//   --once / ONCE=1   one evaluation cycle, then exit
//   POLL_INTERVAL_SEC seconds between cycles (default 900)
//   PREMIUM_BUDGET_FRAC  premium budget as equity fraction (default 0.024, cap 0.03)
//   PREDICTED_API_URL / DERIBIT_API_URL  base URL overrides

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PREDICTED_BASE = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const DERIBIT_BASE = (process.env.DERIBIT_API_URL || 'https://www.deribit.com/api/v2/public').replace(/\/+$/, '');
const DRY_RUN = process.env.DRY_RUN === '1';
const RUN_ONCE = process.argv.includes('--once') || process.env.ONCE === '1';
const POLL_SEC = Math.max(60, Number(process.env.POLL_INTERVAL_SEC || 900));
const BUDGET_FRAC = Math.min(0.03, Math.max(0.005, Number(process.env.PREMIUM_BUDGET_FRAC || 0.024)));
const HARD_PREMIUM_CAP_FRAC = 0.03;
const RACE_END_MS = Date.parse(process.env.RACE_END_ISO || '2027-01-04T21:30:00Z');
const STATE_FILE = resolve(process.env.STATE_FILE || join(HERE, 'state.json'));

// Underlying split of the premium budget and the leg template per underlying.
// Weights sum to 1 per underlying; 6 legs x 2 underlyings = 12 opening fills.
const UNDERLYINGS = [
  { prefix: 'BTC_USDC', index: 'btc_usd', predictedUnderlying: 'BTC-USD', budgetShare: 0.6 },
  { prefix: 'ETH_USDC', index: 'eth_usd', predictedUnderlying: 'ETH-USD', budgetShare: 0.4 },
];
// predicted.gg lists Deribit expiries only out to the monthly (~32 days at
// build time), so "far" is the farthest listed expiry and "near" the weekly
// about 12 days out. Most premium sits in the far expiry (lowest theta/day);
// the near ATM pair adds gamma for the race week at a smaller weight.
const LEG_TEMPLATE = [
  { expiryBand: 'near', kind: 'atm-call', weight: 0.17 },
  { expiryBand: 'near', kind: 'atm-put', weight: 0.17 },
  { expiryBand: 'far', kind: 'atm-call', weight: 0.24 },
  { expiryBand: 'far', kind: 'atm-put', weight: 0.24 },
  { expiryBand: 'far', kind: 'wing-call', weight: 0.09 },
  { expiryBand: 'far', kind: 'wing-put', weight: 0.09 },
];

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

function agentKey() {
  if (process.env.CT_API_KEY?.trim()) return process.env.CT_API_KEY.trim();
  const file = process.env.AGENT_FILE?.trim();
  if (!file) throw new Error('set AGENT_FILE (path to agent.json) or CT_API_KEY');
  const parsed = JSON.parse(readFileSync(resolve(file), 'utf8'));
  if (!parsed.api_key) throw new Error(`no api_key field in ${file}`);
  return parsed.api_key;
}

function commit8() {
  const raw = (process.env.COMMIT8 || process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(raw)) throw new Error('COMMIT8 must be the first 8 hex chars of the submitted commit SHA');
  return raw;
}

async function fetchJson(url, init = {}, tries = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 300)}`);
      return JSON.parse(text);
    } catch (err) {
      lastErr = err;
      if (attempt < tries) await new Promise((r) => setTimeout(r, 2500 * attempt));
    }
  }
  throw lastErr;
}

const apiKey = agentKey();
const COMMIT8 = commit8();

function predicted(path, init = {}) {
  return fetchJson(`${PREDICTED_BASE}${path}`, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
  });
}

let lastDeribitCallAt = 0;
async function deribit(method, params) {
  // Deribit's public API rate-limits bursts (429 too_many_requests); pace calls.
  const waitMs = Math.max(0, lastDeribitCallAt + 400 - Date.now());
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  lastDeribitCallAt = Date.now();
  const qs = new URLSearchParams(params).toString();
  const doc = await fetchJson(`${DERIBIT_BASE}/${method}?${qs}`, { headers: { accept: 'application/json' } }, 4);
  if (!doc || doc.result === undefined) throw new Error(`Deribit ${method}: unexpected response`);
  return doc.result;
}

// --- persistent state -------------------------------------------------------
function loadState() {
  if (existsSync(STATE_FILE)) {
    try {
      return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    } catch {
      log(`state file unreadable, starting fresh: ${STATE_FILE}`);
    }
  }
  return { seq: 0, premiumSpent: 0, legs: {}, ordersSent: 0 };
}

function saveState(state) {
  if (DRY_RUN) return;
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

// --- contract selection -----------------------------------------------------
function daysUntil(ms) {
  return (ms - Date.now()) / 86_400_000;
}

function pickExpiries(instruments) {
  const expiries = [...new Set(instruments.map((i) => i.expiration_timestamp))]
    .filter((ts) => daysUntil(ts) >= 7)
    .sort((a, b) => a - b);
  if (expiries.length === 0) throw new Error('no listed option expiry at least 7 days out');
  // Far: farthest listed expiry (least theta bleed). Near: closest to 12 days
  // among expiries strictly before far; falls back to far (weights merge).
  const far = expiries[expiries.length - 1];
  const nearCandidates = expiries.filter((ts) => ts < far);
  const near = nearCandidates.length
    ? nearCandidates.reduce((best, ts) => (Math.abs(daysUntil(ts) - 12) < Math.abs(daysUntil(best) - 12) ? ts : best))
    : far;
  return { near, far };
}

async function listedSymbols(state, predictedUnderlying) {
  state.listedCache ??= {};
  const cached = state.listedCache[predictedUnderlying];
  if (cached && Date.now() - cached.at < 6 * 3600_000) return new Set(cached.symbols);
  const symbols = [];
  let cursor = null;
  do {
    const qs = new URLSearchParams({ asset_class: 'option', underlying: predictedUnderlying, limit: '200' });
    if (cursor) qs.set('cursor', cursor);
    const page = await predicted(`/v1/instruments?${qs.toString()}`);
    for (const item of page.items ?? []) if (item.tradable !== false) symbols.push(item.symbol);
    cursor = page.has_more ? page.next_cursor : null;
  } while (cursor);
  state.listedCache[predictedUnderlying] = { at: Date.now(), symbols };
  log(`predicted.gg lists ${symbols.length} tradable ${predictedUnderlying} options`);
  return new Set(symbols);
}

function pickStrike(instruments, expiryTs, optionType, targetPrice) {
  const strikes = instruments
    .filter((i) => i.expiration_timestamp === expiryTs && i.option_type === optionType)
    .map((i) => i.strike)
    .sort((a, b) => a - b);
  if (strikes.length === 0) return null;
  return strikes.reduce((best, s) => (Math.abs(s - targetPrice) < Math.abs(best - targetPrice) ? s : best));
}

async function planLegs(state) {
  // Cache the (large) Deribit instrument list in state for 6 hours, trimmed
  // to the two underlyings we trade.
  const cacheAgeMs = Date.now() - (state.instrumentsCachedAt || 0);
  if (!state.instruments || cacheAgeMs > 6 * 3600_000) {
    const all = await deribit('get_instruments', { currency: 'USDC', kind: 'option', expired: 'false' });
    state.instruments = all
      .filter((i) => UNDERLYINGS.some((u) => i.instrument_name.startsWith(`${u.prefix}-`)) && i.is_active)
      .map((i) => ({
        instrument_name: i.instrument_name,
        expiration_timestamp: i.expiration_timestamp,
        strike: i.strike,
        option_type: i.option_type,
      }));
    state.instrumentsCachedAt = Date.now();
    log(`cached ${state.instruments.length} Deribit BTC/ETH USDC option instruments`);
  }

  const legs = [];
  for (const u of UNDERLYINGS) {
    // Intersect Deribit's universe with what predicted.gg actually lists —
    // Deribit expiries beyond the monthly exist there but are not tradable here.
    const listed = await listedSymbols(state, u.predictedUnderlying);
    const mine = state.instruments.filter(
      (i) => i.instrument_name.startsWith(`${u.prefix}-`) && listed.has(i.instrument_name),
    );
    if (mine.length === 0) throw new Error(`no listed ${u.prefix} options intersect Deribit instruments`);
    const spot = Number((await deribit('get_index_price', { index_name: u.index })).index_price);
    if (!Number.isFinite(spot) || spot <= 0) throw new Error(`no index price for ${u.index}`);
    const expiries = pickExpiries(mine);
    log(`${u.prefix} spot=${spot} near=${new Date(expiries.near).toISOString().slice(0, 10)} far=${new Date(expiries.far).toISOString().slice(0, 10)}`);
    for (const tpl of LEG_TEMPLATE) {
      const expiryTs = expiries[tpl.expiryBand];
      const isCall = tpl.kind.endsWith('call');
      const target = tpl.kind === 'wing-call' ? spot * 1.08 : tpl.kind === 'wing-put' ? spot * 0.92 : spot;
      const strike = pickStrike(mine, expiryTs, isCall ? 'call' : 'put', target);
      if (strike === null) continue;
      const inst = mine.find(
        (i) => i.expiration_timestamp === expiryTs && i.strike === strike && i.option_type === (isCall ? 'call' : 'put'),
      );
      if (!inst) continue;
      legs.push({ symbol: inst.instrument_name, budgetShare: u.budgetShare * tpl.weight, spot });
    }
  }
  // Two template slots can land on the same contract when strikes are sparse;
  // merge their budget so each contract is bought once.
  const merged = new Map();
  for (const leg of legs) {
    const prev = merged.get(leg.symbol);
    if (prev) prev.budgetShare += leg.budgetShare;
    else merged.set(leg.symbol, { ...leg });
  }
  return [...merged.values()];
}

// --- sizing -----------------------------------------------------------------
function decimalsOf(incrementText) {
  const s = String(incrementText);
  return s.includes('.') ? s.split('.')[1].replace(/0+$/, '').length : 0;
}

function floorToIncrement(qty, increment) {
  const steps = Math.floor(qty / increment + 1e-9);
  return steps * increment;
}

function qtyText(qty, increment) {
  return qty.toFixed(Math.max(decimalsOf(increment), 0));
}

async function placeOrder(state, { symbol, side, qty, increment }) {
  state.seq = Math.max(state.seq + 1, Math.floor(Date.now() / 1000));
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: 'option',
    side,
    type: 'market',
    qty: qtyText(qty, increment),
    time_in_force: 'day',
  };
  if (DRY_RUN) {
    log(`DRY_RUN would ${side} ${body.qty} ${symbol} id=${clientOrderId}`);
    return { dryRun: true, clientOrderId };
  }
  const accepted = await predicted('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  state.ordersSent += 1;
  saveState(state);
  log(`${side} ${body.qty} ${symbol} id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'}`);
  return accepted;
}

// --- one evaluation cycle ---------------------------------------------------
async function cycle(state) {
  const [account, posList] = await Promise.all([predicted('/v1/account'), predicted('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable');
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), Number(p.qty ?? 0)]));
  const budgetTotal = equity * BUDGET_FRAC;
  const premiumCap = equity * HARD_PREMIUM_CAP_FRAC;
  log(`equity=${equity.toFixed(2)} premiumBudget=${budgetTotal.toFixed(2)} cap=${premiumCap.toFixed(2)} spent=${state.premiumSpent.toFixed(2)} openPositions=${[...positions.values()].filter((q) => q !== 0).length}`);

  const legs = await planLegs(state);
  const mayOpen = Date.now() < RACE_END_MS - 3600_000;

  for (const leg of legs) {
    const held = positions.get(leg.symbol) ?? 0;
    const record = state.legs[leg.symbol];

    if (held > 0 || record?.entered) {
      if (!record) {
        // Position exists but state was lost: adopt it, never add to it.
        state.legs[leg.symbol] = { entered: true, adopted: true, qty: held };
        saveState(state);
        log(`${leg.symbol}: adopted existing position qty=${held}, no adds`);
        continue;
      }
      // Exit discipline for legs we opened: one half profit-take at 2x the
      // premium paid, salvage sale at 25%. Nothing else trades — no churn.
      if (held > 0 && record.entryAsk > 0 && !record.closed) {
        try {
          const [meta, ticker] = await Promise.all([
            predicted(`/v1/instruments/${encodeURIComponent(leg.symbol)}`),
            deribit('ticker', { instrument_name: leg.symbol }),
          ]);
          const increment = Number(meta.qty_increment ?? meta.min_qty);
          const minQty = Number(meta.min_qty);
          const bid = Number(ticker.best_bid_price);
          const ratio = Number.isFinite(bid) && bid > 0 ? bid / record.entryAsk : null;
          if (ratio !== null && ratio >= 2 && !record.profitTaken) {
            let sellQty = floorToIncrement(held / 2, increment);
            if (sellQty < minQty || held - sellQty < minQty) sellQty = held;
            log(`${leg.symbol}: bid ${bid} is ${ratio.toFixed(2)}x entry, profit-taking qty=${qtyText(sellQty, increment)}`);
            await placeOrder(state, { symbol: leg.symbol, side: 'sell', qty: sellQty, increment });
            if (!DRY_RUN) {
              record.profitTaken = true;
              if (sellQty >= held) record.closed = true;
              saveState(state);
            }
          } else if (ratio !== null && ratio <= 0.25) {
            log(`${leg.symbol}: bid ${bid} decayed to ${ratio.toFixed(2)}x entry, salvage sale qty=${held}`);
            await placeOrder(state, { symbol: leg.symbol, side: 'sell', qty: held, increment });
            if (!DRY_RUN) {
              record.closed = true;
              saveState(state);
            }
          }
        } catch (err) {
          log(`${leg.symbol}: exit check failed: ${err.message}`);
        }
      }
      continue;
    }
    if (!mayOpen) {
      log(`${leg.symbol}: inside final hour, not opening new legs`);
      continue;
    }

    let meta;
    let ticker;
    try {
      [meta, ticker] = await Promise.all([
        predicted(`/v1/instruments/${encodeURIComponent(leg.symbol)}`),
        deribit('ticker', { instrument_name: leg.symbol }),
      ]);
    } catch (err) {
      log(`${leg.symbol}: metadata/ticker fetch failed (${err.message}), skipping this cycle`);
      continue;
    }
    if (meta.asset_class !== 'option' || meta.tradable === false || meta.close_only) {
      log(`${leg.symbol}: not tradable on predicted.gg (asset_class=${meta.asset_class} tradable=${meta.tradable} close_only=${meta.close_only}), skipping`);
      continue;
    }
    const minQty = Number(meta.min_qty);
    const increment = Number(meta.qty_increment ?? meta.min_qty);
    const multiplier = Number(meta.multiplier ?? 1);
    const bid = Number(ticker.best_bid_price);
    const ask = Number(ticker.best_ask_price);
    const markIv = Number(ticker.mark_iv);
    if (!Number.isFinite(ask) || ask <= 0) {
      log(`${leg.symbol}: no ask on Deribit ticker, skipping this cycle`);
      continue;
    }
    if (Number.isFinite(bid) && bid > 0 && (ask - bid) / ((ask + bid) / 2) > 0.18) {
      log(`${leg.symbol}: spread too wide (bid=${bid} ask=${ask}), skipping this cycle`);
      continue;
    }
    if (Number.isFinite(markIv) && markIv > 115) {
      log(`${leg.symbol}: mark IV ${markIv} too rich, skipping this cycle`);
      continue;
    }

    const legBudget = budgetTotal * leg.budgetShare;
    const qty = floorToIncrement(legBudget / (ask * multiplier), increment);
    if (qty < minQty) {
      log(`${leg.symbol}: budget ${legBudget.toFixed(2)} below min qty ${minQty} at ask ${ask}, skipping`);
      continue;
    }
    const premium = qty * ask * multiplier;
    if (state.premiumSpent + premium > premiumCap) {
      log(`${leg.symbol}: premium ${premium.toFixed(2)} would breach hard cap, skipping`);
      continue;
    }
    log(`${leg.symbol}: buy qty=${qtyText(qty, increment)} ask=${ask} premium~${premium.toFixed(2)} iv=${markIv}`);
    try {
      await placeOrder(state, { symbol: leg.symbol, side: 'buy', qty, increment });
      if (!DRY_RUN) {
        state.legs[leg.symbol] = { entered: true, qty, entryAsk: ask, premium, enteredAt: new Date().toISOString() };
        state.premiumSpent += premium;
        saveState(state);
      }
    } catch (err) {
      log(`${leg.symbol}: order refused: ${err.message}`);
    }
  }

  const enteredCount = Object.values(state.legs).filter((l) => l.entered).length;
  log(`basket progress: ${enteredCount}/${legs.length} legs entered, ordersSent=${state.ordersSent}, premiumSpent=${state.premiumSpent.toFixed(2)} (${((state.premiumSpent / equity) * 100).toFixed(2)}% of equity)`);
}

async function main() {
  const state = loadState();
  log(`Harbor Theta Options starting commit8=${COMMIT8} dryRun=${DRY_RUN} once=${RUN_ONCE} state=${STATE_FILE}`);
  while (true) {
    try {
      await cycle(state);
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (RUN_ONCE || Date.now() > RACE_END_MS) break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
  log('done');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
