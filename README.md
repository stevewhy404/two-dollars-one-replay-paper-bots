[![make.fun · u-quick-wren-74-4139-two-dollars-one-replay-4c63010b](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/stevewhy404/two-dollars-one-replay-paper-bots/rank.svg)](https://make.fun/leaderboard)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/stevewhy404/two-dollars-one-replay-paper-bots/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

# Two Dollars, One Replay: Paper Bots, Thirty Minutes

A deterministic TypeScript bot that trades 10 SOL of paper money on a
pump.fun replay (`agent-fun/replay/v2`). Standard library only — no
network, no randomness, no wall-clock dependence, so the two harness
executions produce byte-identical action logs.

## Strategy

Tape-momentum entries with strict exits, plus cheap probe round trips
that keep the run above the 20-coin guardrail when momentum signals are
scarce.

- **Entry:** a curve only earns money after surviving 300 slots *and*
  its recent 40-trade tape shows real buying — net SOL flowing in
  (≥ 0.5 SOL), at least 5 buy trades from at least 4 distinct buyers,
  price up 3–80% over the window and sitting within 7% of its window
  high, with real SOL reserves between 1 and 80 SOL.
- **Sizing:** first buy 0.10 SOL, pyramid 0.10 SOL at a time into
  strength only, up to 0.30 SOL per coin; at most 4 momentum positions
  open at once (the 5th slot is kept for probes) and total exposure
  capped at 4 SOL, so even a total loss on every open position stays
  under the 50% max-drawdown guardrail.
- **Exits:** hard stop at −20% vs cost, trailing stop (−25% from peak
  once up 10%), 2x take-profit, 1200-slot max hold, and a fade exit when
  the tape turns against the position.
- **Probes:** 0.02 SOL buy-and-flip round trips, at most one per 500
  slots, until 20 round-tripped coins are banked — cheap insurance for
  the minimum bar (a round trip of at least 0.01 SOL on each of at
  least 20 coins).
- **Determinism:** state comes only from the batch stream; every map is
  iterated in insertion order.

## Layout

- `main.ts` — the whole strategy (entry, exits, probes, pacing).
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored
  byte-identical from the competition kit.

## Grade locally

From the competition kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
