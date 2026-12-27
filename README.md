# Parity Harbor Desk

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/junod1908/parity-harbor-desk-20261228/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/junod1908/parity-harbor-desk-20261228/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

Live forex paper-trading bot for the make.fun bounty
**predicted-forex-week-01** ("Race a live forex bot on predicted.gg
for a week", $100 over 25 paid places). Scoring is annualized
MPPM (gamma = 10) over five forex trading-day splits ending 17:00
New York; paid places require MPPM > 0, at least 10 window fills,
at least 80% of accepted orders tagged `mf1.<commit8>.<n>`, a fresh
Genesis-Lock agent, and forex fills only. Paper trading only — no
real funds anywhere in this repository.

## Strategy

Selective mean reversion across six majors (EUR-USD, GBP-USD,
AUD-USD, USD-JPY, USD-CHF, USD-CAD on Massive FX), picked from a
2024-2026 cross-window backtest on daily bars (774 days, 1.5bp cost
per unit turnover) rather than from intuition:

- For each pair, `z = (last daily log return - 20-day mean) / 20-day
  stdev`. Only pairs with `|z| > 1` trade, fading the extreme move,
  target position `-clip(z/2, -0.5, 0.5)`.
- Momentum (5/20/60-day) lost in every sub-window after costs
  (combined MPPM -0.035 / -0.033 / -0.033 at unit scale). The
  selective mean-reversion portfolio was the only family positive
  across windows: 2024 +0.59bp/day (MPPM +0.014), 2025 -0.22bp
  (-0.007), 2026 +0.28bp (+0.006), combined +0.22bp/day at 8.8bp
  daily vol, worst day -48bp, at a scale where gross exposure caps
  at 50% of equity.
- Sizing is set for gamma = 10, whose variance penalty is roughly
  `260 * 5 * sigma_daily^2` annualized: leverage factor 2 on the
  backtest portfolio (per-pair notional at most about 16.7% of
  equity, typical gross 20-60%, hard gross cap 100%, one clip per
  pair, far below the venue 25%-of-equity opening-order cap).
  Expected daily vol is then about 17.6bp of equity; a 200bp daily
  vol would pay a 0.52 annualized penalty and is refused by design.
- If fewer than three pairs are active, the largest-|z| remaining
  pairs join at 5% of equity so the 10-fill minimum is reached
  early in the week, not on the last day.
- Enter after the 17:15 New York rollover pause for the next split,
  flat by 16:30 New York on the split day: no overnight financing,
  no New Year or weekend gap exposure.
- Daily equity stop -0.35% and profit lock +0.50%, both flatten and
  halt for the split. No averaging down, no chasing the field.

Honest expectation: the measured edge is about +0.44bp/day at the
shipped size with about 39bp of five-day noise, so the race outcome
is mostly luck around a small positive mean. The design goal is to
beat the cash par floor without ever risking the liquidation floor,
not to win a leverage lottery.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt file linking this entry to the
  fresh predicted.gg agent (resting $1 BTC-USD limit, never fills).
- `node/bot.mjs` — the live bot, one-shot per invocation; a scheduler
  runs it every 15 minutes. State (order counter, per-split plan and
  halt flags) is kept in `STATE_PATH` outside the repo.
- `node/bind.mjs` — reproduces the bind order and `PREDICTED.json`.
- `avatar.png` — the agent's custom profile picture.

## Running

```sh
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
  PREDICTED_AGENT_HANDLE=... node bind.mjs

CT_API_KEY=... RACE_COMMIT8=<submitted commit8> STATE_PATH=/path/state.json \
  node bot.mjs
```

Keys come from the environment only and are never committed.
`DRY_RUN=1` prints intended orders without sending them.

## License

MIT — see `LICENSE`.
