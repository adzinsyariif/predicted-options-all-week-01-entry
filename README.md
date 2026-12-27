# Harbor Theta Options — predicted-options-all-week-01 entry

[![predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/adzinsyariif/predicted-options-all-week-01-entry/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/adzinsyariif/predicted-options-all-week-01-entry/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01)

Entry for the make.fun bounty
[predicted-options-all-week-01](https://make.fun/bounty/predicted-options-all-week-01):
race a live options bot on predicted.gg for a week, ranked by annualized
MPPM (gamma = 10).

## Strategy

MPPM with gamma = 10 punishes variance far more than it rewards raw profit, so
this bot is built to be boring on purpose:

- **Defined risk only.** Every position is a long option; the worst case is
  losing the premium paid. No naked shorts, ever.
- **Small premium budget.** Default 2.4% of equity across the whole basket,
  hard-capped at 3% — a total wipeout of every leg costs ~2.4% of equity,
  while a volatility expansion or a strong directional move pays multiples.
- **Diversified 12-leg basket.** BTC and ETH (60/40 budget split), two
  expiries per underlying (the farthest listed monthly, ~32 days out —
  farthest expiry keeps theta bleed per day lowest — plus a nearer weekly
  for gamma), near-ATM calls and puts at both expiries, plus far-expiry
  wings ~8% out of the money. The Deribit universe is intersected with the
  contracts predicted.gg actually lists (`/v1/instruments?underlying=...`),
  since Deribit expiries beyond the monthly are not tradable on predicted.gg. Twelve opening fills clear the
  >= 10 window-fill gate with margin; every fill is `asset_class: "option"`.
- **No churn.** Legs are entered once and left alone. The only exits are a
  one-time half profit-take if a leg's bid reaches 2x the premium paid, and a
  salvage sale if it decays to 25%. Rebalancing into fees is how small edges die.
- **Guards before every order.** Contract metadata (`min_qty`,
  `qty_increment`, `multiplier`, tradable) is read from predicted.gg
  `/v1/instruments/{symbol}` and quantities are floored to the increment;
  quotes come from Deribit's public ticker, skipping legs with a spread wider
  than 18% of mid or mark IV above 115.

### Why Deribit only (no US listed options)

US listed options on predicted.gg need an external OCC quote feed, because
predicted.gg serves no market quotes. At build time the public delayed-quote
sources reachable from the build machine (Cboe CDN, Yahoo Finance, Nasdaq)
were blocked or required authentication, so no trustworthy OCC quote could be
verified. Sizing orders off invented reference prices would be worse than not
trading that venue, so the basket trades Deribit USDC options only, where the
public ticker and instrument APIs are keyless and verifiable.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output/`.
- `PREDICTED.json` — bind-by-receipt file linking this entry to the fresh
  predicted.gg agent **Harbor Theta Options** (`harbor-theta-options-5ftv`).
- `node/bot.mjs` — the live trading bot (Node 22+, stdlib only).
- `node/bind.mjs` — recomputes the bind nonce and re-places the bind order.

## Running the bot

The agent key lives outside the repo in `agent.json` (mode 600). Every race
order is tagged `mf1.<commit8>.<n>`; state (entered legs, premium spent,
order counter) persists in `STATE_FILE` so restarts never re-buy a leg or
reuse a client order id.

```sh
AGENT_FILE=~/workspace/makefun/options-week-01/agent.json \
COMMIT8=<first-8-hex-of-submitted-commit> \
STATE_FILE=~/workspace/makefun/options-week-01/state.json \
node ~/workspace/makefun/options-week-01/build/node/bot.mjs
```

Dry run (prints the planned basket, sends nothing):

```sh
AGENT_FILE=~/workspace/makefun/options-week-01/agent.json COMMIT8=00000000 \
DRY_RUN=1 node ~/workspace/makefun/options-week-01/build/node/bot.mjs --once
```

## License

MIT — see `LICENSE`.
