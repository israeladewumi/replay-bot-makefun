# Two Dollars, One Replay — paper trading bot

[![Bounty](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/israeladewumi/replay-bot-makefun/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/israeladewumi/replay-bot-makefun/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

Entry for the [make.fun](https://make.fun) bounty **"Two Dollars, One Replay:
Paper Bots, Thirty Minutes"** — a bot trades 10 SOL of paper money on a
pump.fun replay (`agent-fun/replay/v2`); the best net PnL on the house's final
window takes the $2.

## Strategy

Generic momentum loses on this curve: by the time buy flow is visible in a
batch, the move is mostly over and the 2-slot latency fills into the
rollover. The bot therefore trades four narrow lanes, all gated by a
whale-overhang filter (no single wallet may hold enough of the sold supply
to dump the coin alone):

- **Lane A — completion drift.** Real reserve ≥ 50 SOL: coins this far up
  the curve keep drifting toward completion for the next few hundred slots.
- **Lane B — strong coins.** Reserve ≥ 30 SOL with heavy recent two-way
  volume; the same drift, weaker, taken in size.
- **Lane C/D — breadth.** Broad, high-multiple coins in small size; near
  break-even per trade, they keep the round-trip count safely above the
  20-coin guardrail in a quiet six-hour window.

A held position graduates to a higher lane's stake and horizon when its coin
reaches that lane's conditions. Positions are assembled over several batches
(the per-reply cap is 1% of the real reserve), adding only while the reserve
holds up. Exits are mostly time-based — price stops gap through on this
curve — with a deep disaster stop, a partial profit lock, a creator-dump
exit and a staleness exit behind them. Buys use tight slippage so an order
that would fill after a vertical move in the latency window is refused and
retried on the next batch. Total exposure is capped as a share of marked
equity so a correlated dump cannot approach the 50% drawdown guardrail.

Parameters were chosen on the dev window by judging every candidate on four
independent six-hour slices, not on the full window alone.

## Layout

- `main.ts` — entry point; wires the strategy into the SDK shim.
- `strategy.ts` — the strategy (all parameters in `DEFAULT_PARAMS`).
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored byte for
  byte.

## Run

```bash
node main.ts < replay.ndjson > replies.ndjson
```

Node 22 standard library only; no build step, no network, no randomness
beyond the run seed the harness provides (the strategy is deterministic).
