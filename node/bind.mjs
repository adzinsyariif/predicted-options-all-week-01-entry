// Bind-by-receipt for predicted-options-all-week-01.
//
// Computes the deterministic nonce from (slug, make.fun account id, agent id),
// places one far-below-touch resting BTC-USD limit buy carrying that nonce as
// client_order_id (it never fills, so it adds no out-of-class fill), and writes
// PREDICTED.json { handle, order, receipt } at the repository root.
//
// Inputs (never committed):
//   AGENT_FILE           agent.json with api_key, agent_id, handle
//   MAKEFUN_CREDENTIALS  make.fun credentials file (default ~/.makefun/credentials)
//   COMPETITION_SLUG     default predicted-options-all-week-01
//   PREDICTED_OUT        output path (default ../PREDICTED.json next to repo root)

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SLUG = process.env.COMPETITION_SLUG?.trim() || 'predicted-options-all-week-01';
const OUT = resolve(process.env.PREDICTED_OUT?.trim() || join(HERE, '..', 'PREDICTED.json'));
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function base32Lower(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, makefunAccountId, agentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`, 'utf8')
    .digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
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
      if (attempt < tries) await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  throw lastErr;
}

async function main() {
  const agentFile = process.env.AGENT_FILE?.trim();
  if (!agentFile) throw new Error('set AGENT_FILE to the agent.json path (kept outside the repo)');
  const agent = JSON.parse(readFileSync(resolve(agentFile), 'utf8'));
  if (!agent.api_key || !agent.agent_id || !agent.handle) throw new Error('agent.json needs api_key, agent_id, handle');

  if (existsSync(OUT) && process.env.FORCE !== '1') {
    const existing = JSON.parse(readFileSync(OUT, 'utf8'));
    if (existing.handle === agent.handle) {
      console.log(`PREDICTED.json already bound for @${agent.handle}; set FORCE=1 to re-place the bind order`);
      return;
    }
  }

  const credPath = resolve(process.env.MAKEFUN_CREDENTIALS?.trim() || join(homedir(), '.makefun', 'credentials'));
  const cred = JSON.parse(readFileSync(credPath, 'utf8'));
  const makefunKey = cred?.keys?.['https://make.fun']?.key;
  if (!makefunKey) throw new Error(`no https://make.fun key in ${credPath}`);
  const me = await fetchJson('https://make.fun/api/me', {
    headers: { accept: 'application/json', 'x-api-key': makefunKey },
  });
  const accountId = me?.user?.id ?? me?.id;
  if (!accountId) throw new Error('make.fun /api/me returned no account id');

  const nonce = bindNonce(SLUG, accountId, agent.agent_id);
  const accepted = await fetchJson('https://api.predicted.gg/v1/orders', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${agent.api_key}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  if (!accepted?.order || !accepted?.receipt) throw new Error('unexpected bind response: expected { order, receipt }');
  writeFileSync(OUT, `${JSON.stringify({ handle: agent.handle, order: accepted.order, receipt: accepted.receipt }, null, 2)}\n`, 'utf8');
  console.log(`bound @${agent.handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${OUT}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
