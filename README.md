[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/chuck147147/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/chuck147147/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# Stocks Race Bot — make.fun stocks-race-24h-20261202-0400

A 24-hour tokenized-stock trading bot. Strategy: start 95% invested across the
4 symbols, rebalance every 90 bars toward 25% weights tilted by 120-bar
momentum (clamped ±5pp), and run an armed trailing stop (arms after +1.5% from
cost, sells the whole position on a 1.0% pullback from the peak; re-enters only
on a new high with positive 120-bar momentum). Long-only; parameters sit in a
wide plateau (arm 1.0–2.0%, trail 0.8–1.5%, rebalance 60–120 bars all land
+$4.4–+$8.9 on dev).

## Verified (kit grade-local, `--driver process`, two executions, byte-identical)

- Net PnL **+$8.087017 USDC** (return 0.81%; 90% interval −$5.88 .. +$20.73)
- **48 trades**, win rate 50%, max drawdown **1.14%**, Sharpe 0.0213, 0 rejected
- Fees $3.598 (at 2× fees still +$4.48); guardrails met
- `action_log_sha256` a33b6d6050fa0b22a00ba9a3a99429c73b1504393e738719e95f2140d6c31b55
