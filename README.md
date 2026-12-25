# solana-hourly-bot-makefun

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/15315980484c-lgtm/solana-hourly-bot-makefun/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/15315980484c-lgtm/solana-hourly-bot-makefun/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/15315980484c-lgtm/solana-hourly-bot-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/15315980484c-lgtm/solana-hourly-bot-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/15315980484c-lgtm/solana-hourly-bot-makefun/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/15315980484c-lgtm/solana-hourly-bot-makefun/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

A paper-trading bot for the `agent-fun/bars-replay/v1` hourly-bars replay:
dip-buying mean reversion over a universe of Solana symbols, designed for
a roughly 72-hour scored window against a buy-and-hold baseline. No real
funds, no network, no clock, no randomness — the same bars always produce
the same orders.

## Strategy

- **Risk-adjusted dip ranking.** Each symbol is scored by how far it has
  fallen over a blend of 6h/12h/24h returns, divided by its hourly
  volatility, so a sharp but orderly dip outranks a violent crash of the
  same size. (On the kit's dev window, hourly momentum entries
  systematically bought local tops; buying oversold dips instead was
  consistently profitable.)
- **Cash is a position.** Entry filters require a real dip — down over
  12h, at or below the 24h average — that is not a crash (the 24h fall is
  capped). Total exposure scales with market breadth (the share of
  symbols trending up): highest when the market is mixed-to-weak and dips
  are plentiful, lower in a broad rally (few dips) or a broad crash
  (falling knives).
- **Volatility sizing with hard caps.** At most five names, each targeted
  well under a 25% max weight, smaller for wilder symbols, and shrunk
  further when pool depth implies large price impact. Winners that
  appreciate toward the weight cap are trimmed.
- **Hysteresis exits.** A position is held through the bounce until the
  dip score has clearly faded, so turnover (and fees) stay low. Hard
  exits: a −7% stop versus cost and a trailing drawdown from the peak
  close since entry, followed by a short re-entry cooldown. Portfolio
  drawdown from peak equity de-risks in steps, well inside a 25%
  max-drawdown guardrail.
- **Trade-count insurance.** If late in the window too few orders have
  been sent to safely clear a minimum-trades guardrail, the bot takes
  tiny (~1% of equity) one-bar probe positions in the best-ranked symbol.

## Run

Requires Node 22.18 or later (TypeScript runs as-is). The bot speaks the
bars-replay line protocol on stdin/stdout:

```sh
node main.ts
```

`vendor/makefun-bars.ts` is the vendored protocol shim; `main.ts` holds
the strategy.

## Test

```sh
node --test main.test.ts
```

## License

MIT — see [LICENSE](LICENSE).
