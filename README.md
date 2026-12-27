# theta-guard-options-race

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/sadiomonro-boop/theta-guard-options-race/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/sadiomonro-boop/theta-guard-options-race/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Theta Guard: a small, deep-in-the-money options book for the predicted.gg
options race. Scoring is annualized MPPM with gamma = 10, so variance is
expensive and premium decay is the quiet enemy. The bot therefore buys
far-expiry (late January 2027 or later) deep-ITM Deribit contracts — a BTC
call struck at 0.55x-0.75x spot (target 0.04 BTC) balanced by an ETH put
struck at 1.25x-1.55x spot (target 0.4 ETH) — in four minimum-size
tranches per leg, at least 45 minutes apart, with total premium at risk
capped at 4% of equity and spreads above 5% refused. Deep-ITM contracts
carry delta near one and very little theta, so the book behaves like a
small, slightly net-long spot position instead of a lottery ticket. One
cheap US listed SPY call (a single contract, ask at most $1.50) is
attempted during the NYSE session only when a real public quote from
CBOE delayed data qualifies; prices are never guessed. Hard halts flatten
everything to cash at -0.4% on the day or -1.2% cumulative — finishing at
par beats finishing negative — and before the deadline the Deribit legs
are sold back in minimum steps unless the bid sits more than 8% under the
Deribit mark. Every order is an option tagged `mf1.<commit8>.<n>` with a
restart-safe persisted counter. The sandbox entrypoint (`main.ts`) only
copies `PREDICTED.json` to the output directory; live trading runs in
`node/bot.mjs` on the entrant's own machine.

## Run it

```sh
# 1. Bind the fresh predicted.gg agent (writes PREDICTED.json at repo root)
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
PREDICTED_AGENT_HANDLE=... node node/bind.mjs

# 2. Dry run: fetch quotes and account, print the plan, place no orders
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of submitted commit> \
BOT_STATE=/path/to/state.json DRY_RUN=1 node node/bot.mjs

# 3. Live daemon (polls every POLL_SEC seconds, default 300)
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of submitted commit> \
BOT_STATE=/path/to/state.json POLL_SEC=300 node node/bot.mjs
```

Node 22+, standard library only, no dependencies to install.

---

<sub>Entered on [make.fun](https://make.fun/?ref=plucky-panda-24&utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for cash rewards</sub>
