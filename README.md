# Harbor

**A buyback desk for Solana project treasuries that runs on fixed rules.** A Squads spending limit caps its daily USDC onchain. CoinGecko volume and VWAP set the size of every slice. It won't buy right after liquidity is pulled, into wash-traded volume, or into a price spike. It burns what it buys and records every buy and every refusal onchain.

Entry for the CoinGecko × Superteam *Long Tail* hackathon, Trading & Financial Markets track.

> Harbor promises **execution quality you can check**, not price support. Each slice comes with what you paid against the market, how much supply you removed, and what the desk refused to buy and why.

**Judge quickstart** (no keys, no wallet, about two minutes):

```bash
npm install && npm test
```

```bash
npm run verify -- --state examples/desk-pump
```

```bash
npm run devnet:controls
```

```bash
npm run web
```

- `npm test` runs the guard, sizing, chain, backtest and verify tests (90 of them).
- `verify` re-derives a real 10-decision run on PUMP from its stored CoinGecko data: 2 buys, two refusals for wash-traded volume, and every hourly root.
- `devnet:controls` runs the Squads v4 controls against the pinned mainnet program in LiteSVM (its report goes to `state/`; the repo stays clean): the cap, the destination lock and the kill switch, with a rogue transfer refused. The same controls already ran on Solana devnet; [the transactions are linked below](#how-solana-is-used).
- `web` opens the dashboard at http://localhost:4173. Start with **Ledger**, then **Onchain controls**, then **Backtest**.

---

## Who it is for

This is for the treasury or ops lead at a small-to-mid Solana project that has publicly committed to buy back its token. Today they do one of three things:

- click "swap" from the multisig once a day,
- hand USDC to an opaque market maker, or
- run an ad-hoc bot that holds a hot key and has no cap.

Harbor gives them three things in place of that:

1. **A hard cap the bot cannot exceed.** The executor key is not a multisig member. It can only call `spendingLimitUse` on a Squads v4 spending limit: one USDC mint, a daily period, and one destination, the venue, never the executor itself. A fully compromised desk can only push the remaining cap to the venue. The worst case is 2 × H: the rest of one period and all of the next, a few minutes apart across the boundary (see [the blast radius](#blast-radius)).
2. **Rules that decide when and how much.**
   - Eight rules (R0–R6 and PX) check every slice and fail closed.
   - Each slice is sized as the smallest of seven caps: schedule, participation, day participation, impact, catch-up, day budget, and the onchain remaining.
3. **A record anyone can check.**
   - Every decision, including SKIP, WAIT and PAUSE, gets a memo carrying the sha256 of its evidence.
   - Every hour a Merkle root of that hour's decisions goes onchain.
   - `npm run verify` re-derives every decision from the stored CoinGecko data it used: the parsed responses (every candle, trade, pool and token field), each with the sha256 of the raw response. It also rebuilds what the desk carried between decisions instead of trusting it: the day's spend from earlier fills, cooldowns from earlier refusals, and the reserve history the LP-pull rule used.

## How CoinGecko API is used

The data layer is [`src/data`](src/data). It runs on three tiers:

- Pro (`x-cg-pro-api-key`)
- Demo (`x-cg-demo-api-key`)
- keyless GeckoTerminal at 30 calls/min

Every response is wrapped with its endpoint, tier and fetch time. Every decision stores those raw responses, and it is their hash that goes onchain.

| Endpoint (onchain API) | Used for |
|---|---|
| `GET /networks/solana/pools/{pool}?include=base_token,quote_token,dex&include_composition=true` | Reserves (y, the executing pool's quote side), price, base/quote USD, 1h/24h volume and buys/sells; feeds R0, R1 (stored L snapshots) and impact |
| `GET /networks/solana/pools/{pool}/ohlcv/minute?aggregate=1` and `…/minute?aggregate=15`, `…/hour` | Arrival price, 30-min TWAP for R3, slot VWAP, intraday volume profile h(k), ADTV |
| `GET /networks/solana/pools/{pool}/trades` | Wash stats for R2: round-trip share, top-buyer share, effective counterparties; same-minute VWAP for the receipt |
| `GET /networks/solana/tokens/{mint}/info` | Mint and freeze authority for R5 |
| `GET /networks/solana/pools` and `/networks/solana/tokens/{mint}/pools` | Backtest universe (preregistration amendment 2): established tokens' PumpSwap and DAMM v2 pools |
| `GET /networks/solana/tokens/{mint}` | Token decimals for the watchlist and the calibration |
| `GET /networks/solana/pools/{pool}/liquidity_events` (Analyst) | R1 LP-pull: adds/removes over the last 60 min, relative to the L before that window |
| `GET /networks/solana/dexes/{dex}/pools`, `/pools/megafilter` (megafilter needs a key) | Backtest universe: PumpSwap and Meteora DAMM v2 pools, live and collapsed |
| `GET /networks/solana/pools/{pool}/ohlcv/minute?aggregate=5&before_timestamp=…` | Backtest history: 5-minute candles over the preregistered window |

**Without a key**, the desk runs on GeckoTerminal at 30 calls/min, and caches slow inputs (15-min and hourly candles, token info). R1 then works from stored reserve snapshots, so it reports `CANT_CHECK` until the desk has a 15–75 minute old snapshot, and `CANT_CHECK` blocks. **With the Analyst key**, R1 reads `liquidity_events` directly.

## How Solana is used

The chain layer is [`src/chain`](src/chain). It uses Squads v4 (`@sqds/multisig`), SPL Token and the Memo program.

1. **Treasury.** A 2-of-2 autonomous Squads multisig. Its vault holds USDC.
2. **Mandate.** A config transaction adds a spending limit. It is proposed, approved 2/2 and executed, and carries the memo `harbor:mandate:<sha256 of the mandate>`. The limit covers:
   - amount = H (the daily hard cap)
   - period = Day
   - mint = USDC
   - members = [executor]
   - destinations = [the venue] (not the executor)
3. **One slice is one atomic transaction:**
   - `spendingLimitUse` (vault → venue USDC; the executor never holds the USDC)
   - the venue's token transfer to the executor
   - `burnChecked` of everything bought
   - `memo` with `harbor:v1|m=<mandate>|s=<sliceId>|a=BUY|usd=<size>|e=<evidenceHash>`

   If any step fails, nothing moves.
4. **Refusals are onchain too.** SKIP, WAIT and PAUSE get a memo of their own. Each hour, a memo commits the Merkle root of every decision in that hour.
5. **Proven guarantees,** run against the mainnet Squads v4 program bytes:
   - an overspend by the executor fails with `SpendingLimitExceeded`;
   - a transfer to any other destination, including the executor itself, fails with `InvalidDestination`;
   - `RemoveSpendingLimit` stops the desk on its next tick (`HALT`);
   - the limit resets after a day.

   See [`test/controls.test.ts`](test/controls.test.ts), [`web/data/controls-local.json`](web/data/controls-local.json) and, on devnet, [`web/data/controls-devnet.json`](web/data/controls-devnet.json).

**On Solana devnet** (2026-12-11; report in [`web/data/controls-devnet.json`](web/data/controls-devnet.json)). Every link opens the transaction or account on the explorer:
- the treasury: [multisig](https://explorer.solana.com/address/AV8fuHsBYE7od4mUK1PuRhRZTpxezZkcrF9oqqSqWii2?cluster=devnet), [spending limit](https://explorer.solana.com/address/23frLWyHrXv6UA3b4eJeaMh1kM59s6UAsxxHkn9tC1Mx?cluster=devnet) ($30/day, member = executor, destination = venue), created by a config transaction [approved 2/2](https://explorer.solana.com/tx/FigjrkEba1HzdULGih3euEiPogA84Fhy4c2tArvZqs52X4VajDioiE9EViFxeYQjzV7UtBkHgYMQWgzaNpK9eQT?cluster=devnet) whose memo carries the mandate hash, then [executed](https://explorer.solana.com/tx/2YGNBDjt16FcdgxmAxSxDDZuD4CYEM8Ao1W3Br7MvuYjdqNQKx6BwbZZafipW49VQTzP9ZfNENXg6Cw9KzazEB1h?cluster=devnet);
- [one atomic slice](https://explorer.solana.com/tx/65heCib4Ra5SSriubDQ5Fs1W8qwai6rjjhio6ajzGS3GgC1UJgB1RE7wV2DZmh9TwDsVnWtTWSoeDkub74ecHgur?cluster=devnet): $3.00 of mock USDC through `spendingLimitUse`, 1,233 mock tokens bought and burned, and the memo, in one transaction;
- [a rogue overspend](https://explorer.solana.com/tx/17SCvaLvxDcndLB4UXPWaG9cojMGGfjE14JwHEEWyzHukzbS92hzqNrPDHZqeESVXQhKZK15khp1yN8HTpncfaG?cluster=devnet) of $28 with $27 left, which failed onchain with `SpendingLimitExceeded` (Squads error 6026);
- [a payment to the executor itself](https://explorer.solana.com/tx/4ypLxtJNCZHxsQWkGuLPRzzLi1UJhc2pxKMjcSg1J6VNu7siTbqoRigoyjVrsBjE11r39nD6KTfiXZZFZUy6WumZ?cluster=devnet), which failed with `InvalidDestination` (6025);
- the kill switch, `RemoveSpendingLimit` [approved 2/2](https://explorer.solana.com/tx/58ehhScxGeBRcD5XtJQstD1H7Z2HNpUQMGrRgmuGAofuEyBigX2oG4CoiAmyrN4jZYysqYWxLaU6AzSdfpqMKvkB?cluster=devnet) and [executed](https://explorer.solana.com/tx/5LmeWfMQpyupB7JfnURY8ZfoknZJSvogQzYGjBM5EqijEnf13w626jv6vtR438kERBVT1obAaEa1VrGVJje5b8LC?cluster=devnet), after which the desk decides `HALT` and [a $1 spend](https://explorer.solana.com/tx/5A2BLmcPgFxdLSC9QyaXiYboZ2ETfoivYJeT5Bpp14RgpGsCDQcATLZe7EYffTXD22rA9WA6MnaWLQeq7rXUF919?cluster=devnet) fails with `AccountNotInitialized`.

The three refused transactions were sent without preflight, so the program's refusal is onchain and public, not just a client-side error. Devnet's Squads v4 deployment is a different build from mainnet's (sha256 `97fb2a5c08e5df5e…` against the pinned `dec8d3e0…`), so between this run and the LiteSVM tests the same controls held on two builds. Everything here is devnet SOL and tokens Harbor minted for the test: no real funds.

**Where it runs.**
- With a funded payer (`--devnet`), on devnet, as above.
- Without one, in **LiteSVM** on the Squads v4 program bytes read from **mainnet**, the build real treasuries use. They are read once from the public RPC, cached, and checked against a sha256 pinned in [`src/chain/chain.ts`](src/chain/chain.ts). Real signatures, real program errors, no network after the first run.
- **Nothing here signs a mainnet transaction or touches real funds.**

The swap leg on local and devnet is a stand-in venue priced by the constant-product formula on live mainnet reserves.

### Blast radius

What a stolen executor key can do:

- Squads resets a daily limit on its own clock: one day after `lastReset`, not at midnight UTC. A thief who drains the remaining cap just before a reset and the fresh H just after can therefore move **2 × H within a few minutes**. The destination rule only bounds where it goes.
- In this build the destination is the venue, which pays out tokens that are burned in the same transaction. The venue here is a stand-in: a keypair holding mock tokens, which the desk process also signs for, because there is no real pool for mock USDC on LiteSVM or devnet. So a compromised desk *server* in this build could also take what reaches the venue; the Squads limit still caps that at 2 × H. On mainnet the destination must likewise be an account the executor cannot drain: an RFQ counterparty, or a small swap-and-burn program that takes the USDC and returns nothing to the executor.
- Routing through Jupiter from the executor's own wallet would mean naming the executor as the destination. That is simpler, but then a thief can keep up to 2 × H. Harbor does not do that.

## The rules

All rules fail closed: if the data to check a rule is missing or stale, the rule returns `CANT_CHECK` and the slice is skipped.

| Rule | Refuses when | Default |
|---|---|---|
| R0 freshness | the newest 1-min candle or pool snapshot is too old | 5 min (1 h in quiet pools) |
| R1 LP pull | net liquidity removed over the last 60 min is a large share of L; one big removal pauses | skip at 10%, pause 24h at a single 25% removal |
| R2 wash | round-trip share of volume, one wallet's share of buys, too few effective traders, or volume up 3x with no new traders. Can't check (so blocks) when the trades on hand are too few for what the pool reports, or there is no 7-day baseline | 40% / 35% / 5 |
| R3 spike | the 1h return and the premium over VWAP are both high, or price is far from its 30-min TWAP | 8% and 3%; 3% from TWAP; 2h cooldown |
| PX premium | price is above the 7-day VWAP by more than π_max (below that, the premium shrinks the slice) | 4% |
| R5 safety | the mint or freeze authority is set when the mandate says it must not be | both must be revoked |
| R6 slippage | this slice needs more slippage than the ceiling (model impact + 25 bps pad) | 100 bps |
| R4 quote gap | the Jupiter quote is more than 50 bps worse, or 100 bps better, than the CoinGecko-modeled price | 50 / −100 bps |

The thresholds live in [`src/core/mandate.ts`](src/core/mandate.ts). The rule code is in [`src/core/guards.ts`](src/core/guards.ts), and [`src/core/decide.ts`](src/core/decide.ts) combines it with sizing.

## Slice sizing

Sizing is in [`src/core/sizing.ts`](src/core/sizing.ts). With daily budget B_d, slot k of the day, intraday volume profile h(k), price premium π against VWAP, and pool depth y:

```
s = min( schedule (below),                        tilted down when price is above the 7-day VWAP
         ρ · min(ADTV·h(k), trailing slot volume),   participation, wash volume removed
         ρ_day · ADTV − spent today,
         I · y / (1 − f),                         impact cap (I = 50 bps) from constant-product math
         max(κ · B_d / n, s_min),                 catch-up limit (n = 96 slots a day, κ = 4)
         B_d + carry − spent,                     day budget
         remaining on the Squads limit )          onchain cap
```

- **Schedule:** `B_d·h(k)·m(π) + backlog/slotsLeft`. If that is below `s_min = max($1, fixed cost / 10 bps)` but what is owed so far (this slot plus the backlog) has reached `s_min`, the slice is `s_min`. Small budgets therefore buy about every `s_min / (B_d·h)` slots; the $20/day demo buys about once an hour.
- Anything smaller waits, and its dollars roll into the backlog.
- The constant-product premium for a buy of q' USD into a pool with quote depth y and fee f is `(1 + q'/y)/(1 − f) − 1`.

## Backtest (preregistered)

The plan was committed before this repo fetched any data from the window (but after the window, Oct–Nov 2026, had closed):

- **Plan:** [`prereg/PREREGISTRATION.md`](prereg/PREREGISTRATION.md) and [`prereg/plan.json`](prereg/plan.json). It fixes the window (Oct–Nov 2026, November held out), the universe rule and seed, the budget rule, the fill model, the metrics and the sensitivity grid, committed before the first data fetch. Three dated amendments (numbered 2–4), each written before any strategy was simulated, are at the end of the plan and listed under "Deviations" in the results. The git history shows the order.
- **Universe:** 20 PumpSwap and Meteora DAMM v2 pools ([`prereg/universe.json`](prereg/universe.json), every draw listed): 5 each in the $50k–250k and $250k–1M reserve bands, 4 in $1M–5M, PUMP/USDC, and 5 pools that were live at the window start and have since collapsed below $50k.
- **Strategies**, all spending the same USDC (whatever Harbor hasn't spent by the window end is bought over the next day: "forced completion"):
  - **one-shot**: each day's budget at one hour, averaged over all 24 start hours
  - **TWAP**: equal slices every 15-minute slot
  - **Harbor c0**: sizing and caps only
  - **Harbor c1**: c0 plus the PX premium rule
  - **Harbor c2**: c1 plus the guards that candles can support (R3, R6)

### What it found

Full tables in [`results/RESULTS.md`](results/RESULTS.md) and the Backtest tab.

- **Preregistered headline:** Harbor paid less than TWAP in 14 of 20 pools, median −526 bps of average price. Don't read much into that number, for two reasons.
- **Six pools never tested Harbor.** The five collapsed pools and CRUSH traded too little before the window ($111/day at most). Their $10/day budget never cleared Harbor's caps, so all of it was bought in the day after the window. On the **14 pools where Harbor did buy**: cheaper than TWAP in 10, median −385 bps, only 1 significantly better and 0 worse.
- **The market fell.** The median pool fell 48%, and Harbor's caps and premium rule defer spending, so spending later won. On the 14 tested pools the gap (mean −371, median −341 bps) splits into caps and deferral −266 (median −12), premium rule −101 (median −170) and guards −4 (median −1). The premium rule's step is itself largely drift: it spends less when the price is above its 7-day VWAP.
- **No evidence of timing skill.** An exploratory comparison with a TWAP spending the same dollars on the same days looked good (Harbor cheaper in 14 of 14, median −62 bps). But it gives Harbor the same edge or more on price paths with every return's sign flipped at random (medians −64 to −105 bps), so the benchmark favours Harbor by construction. We report it and the null side by side, and claim nothing from it.
- **At treasury scale the caps cost money.** At a fixed $10k/day Harbor is cheaper than TWAP in only 8 of 20 (median +1,274 bps, 4 significantly worse). The caps push most of the budget past the window, and the preregistered one-day forced completion then moves thin pools hard. A live desk doesn't force completion, and `npm run mandate` flags such a budget as not feasible before anyone signs.
- **With the trend removed, Harbor loses.** On the 14 tested pools with each pool's in-window trend taken out (exploratory), Harbor is cheaper than TWAP in only 4 of 14, median +152 bps, largely because the budget it defers is bought after the window. We call that inconclusive, not a win.
- **What the backtest does support is narrower: the premium rule keeps spend out of spikes, at a price.** Harbor spent 2.3% of its tested-pool dollars in reverted spikes vs 4.6% for TWAP. That comes from the premium rule (5.0% with sizing alone, 2.4% with it), which is the rule doing what it says, since a spike is a buy well above VWAP. It holds with the trend removed (2.6% vs 5.4%), and there the rule costs about 57 bps on average. The R3 spike guard and the other guards add about nothing, and R1 (LP pulls) and R2 (wash) can't be replayed from candles. Their case is the refusals the live desk records, not a backtest number.
- **Planned is not realized.** Harbor never *planned* a slice above its participation, impact or premium caps, but it plans from expected and trailing volume. Realized 5-minute volume in thin pools is lumpy. On the tested pools, the median pool's 95th-percentile slice was 135% of its slot's volume, 43.5% of Harbor's in-window fills were above 5% of realized slot volume (TWAP 52.0%), and 9.8% landed in slots with no other trades (TWAP 26.8%). The $1 minimum slice overrides the participation cap there.
- **Harbor's fills cost more against arrival than TWAP's.** Median cost against each fill's own arrival price on tested pools, including Harbor's own displacement: Harbor 40.9 bps, TWAP 34.5, one-shot 57.1. Harbor's slices are larger and fewer than TWAP's, so each one moves the pool more; the per-fill cost is reported with every live buy too.
- **Disclosed in Deviations:** the live bands are survivors (picked by today's volume and reserves). The plan was committed after the window closed but before this repo fetched its data. The analyses above were added after the first run, following an independent review, without changing any preregistered number.

Limits: R1 and R2 need liquidity events and per-trade wallets for past months, which candles don't carry, so the backtest tests only PX, R3 and R6. Depth is reconstructed from today's reserves (constant L), and collapsed pools use a turnover floor. Each pool's reserve snapshot is pinned in [`results/inputs.json`](results/inputs.json), so a re-fetch reproduces the depth and reports any candle drift.

## Run it

Requires Node 20+. Everything below works **without any API key**.

```bash
npm install
```

```bash
npm test
```

**Check what this machine can run** (data tier, Analyst endpoints, devnet payer; never prints a key):

```bash
npm run doctor
```

**Your own token.** `npm run mandate` builds a mandate from live CoinGecko data: the deepest PumpSwap or DAMM v2 pool, the 28-day median volume, the fee and the token authorities. It then checks the budget can be spent within the mandate's own limits, and prints the Squads spending limit to propose. Add `--write` to save it as `mandate.json`; tick, desk and verify then use it.

```bash
npm run mandate -- --token pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn --budget 5000
```

At $5,000/day, PUMP/USDC passes: about 96 slices of about $52, each a modeled 30 bps including the fee. At a Pump.fun-sized budget (we used $440k/day, an assumption; its real pace moves with its revenue) the check says no: that is 15% of the pool's daily volume, above the 10% day-participation cap.

**One live decision on PUMP/USDC (paper):**

```bash
npm run tick
```

**Prove the onchain controls**, locally in LiteSVM with the real Squads v4 program:

```bash
npm run devnet:controls
```

**The desk.** Each tick it makes a live decision, runs an atomic slice through Squads in LiteSVM, and writes a memo for every decision plus an hourly Merkle root:

```bash
npm run desk -- --exec local --ticks 8
```

One decision per 15-minute slot is the design, so 8 ticks take about two hours (`--interval 60` makes them a minute apart, but each one is then a new slot of the same mandate, so it shows decisions, not a realistic day). The checked-in `web/data/snapshot.json` (raw evidence in `examples/desk-pump/`) holds a 10-decision run on PUMP (about 2.5 hours on 10–11 Dec 2026, local execution: 2 buys of $1, 3 refusals: two live R2 wash refusals at 45.1% and 55.9% round-trip volume and one R2 "can't check", 5 waits; `verify` re-derives all 10 and the 3 hourly roots) plus the paper watchlist.

**Re-derive every decision** from the stored inputs and check hashes, memos, roots and the context carried between decisions. Tampering tests are in [`test/verify.test.ts`](test/verify.test.ts):

```bash
npm run verify -- --state state/desk-local
```

`examples/desk-pump/` is the checked-in run behind the dashboard snapshot, with its raw evidence (about 550 KB per decision), so `npm run verify -- --state examples/desk-pump` works on a fresh clone. The desk was stopped mid-hour by the old code, so its last decision is re-derived but not under a root, and `verify` says so. The desk now commits the open hour's root when stopped.

**Shadow watchlist.** The same rules in paper mode on several pools at once; every refusal is stored with its evidence:

```bash
npm run watch -- --rounds 1
```

**Is the impact model right?** Compares the constant-product premium against Jupiter quotes, read-only:

```bash
npm run calibrate
```

**Dashboard** at http://localhost:4173:

```bash
npm run web
```

**Backtest.** Print the committed results:

```bash
npm run backtest:run -- --cached
```

Or recompute everything. The universe is committed, so the fetch only downloads the 20 pools' candles (keyless works but takes a while under rate limits; with a key it takes about a minute). The run uses the reserve snapshots pinned in `results/inputs.json` and reports any candle drift:

```bash
npm run backtest:fetch && npm run backtest:run
```

### Optional keys and devnet

Copy `.env.example` to `.env`. The file is gitignored.

- `COINGECKO_PRO_API_KEY` (Analyst plan) turns on `liquidity_events` for R1 and megafilter for the universe. `COINGECKO_DEMO_API_KEY` also works.
- `SOLANA_DEVNET_RPC` is optional; the public devnet RPC is the default.
- `npm run devnet:controls -- --devnet` and `npm run desk -- --exec devnet` need about 0.3 devnet SOL in the payer whose address the command prints. Fund it at https://faucet.solana.com. Keypairs are generated into `.keys/`, which is gitignored.

## Layout

```
src/core      mandate, guards, sizing, decide, impact math, stats, hashing      (pure, unit-tested)
src/data      CoinGecko / GeckoTerminal client and parsers, Jupiter quotes (read-only)
src/desk      view assembly from raw responses, tick, local store
src/chain     LiteSVM / devnet chain, Squads treasury, atomic slice, probes, kill switch
src/backtest  universe selection, replay engine, report
src/cli       mandate, tick, desk, watchlist, calibrate, doctor, devnet-controls, verify, backtest-fetch, backtest-run, web
prereg/       preregistration (committed before the window data was fetched; amendments dated)
results/      backtest output
web/          dashboard (static; served by src/cli/web.ts)
```

## Three-minute demo script

**0:00–0:20 · Hook.**
- Pump.fun commits half its net revenue to buying and burning PUMP ([The Block, Apr 2026](https://www.theblock.co/news/ecosystems/2026-04-28-pump-fun-burns-370-million-pump-399288)). CoinGecko Research counted over $1.4B of token buybacks from 1 Jan to 15 Oct 2025 ([CoinGecko](https://www.coingecko.com/research/publications/token-buybacks)).
- Someone clicks those buttons. Jupiter's co-founder publicly asked whether its $70M+ of 2025 buybacks did anything ([KuCoin News](https://www.kucoin.com/news/flash/jupiter-co-founder-considers-halting-jup-buybacks-community-proposes-staking-and-protocol-asset-rewards)).
- Harbor runs a buyback on rules anyone can check, and it cannot overspend even if it is hacked.

**0:20–0:50 · The mandate and the cap.** Open the dashboard's **Onchain controls** tab.
- The mandate: $20/day, $30 hard cap, 5% participation, 4% premium limit, burn.
- The multisig, the vault, and the spending limit: amount, remaining, executor and destination.
- The config transaction's memo carries the mandate hash. "The multisig approved exactly these rules."

**0:50–1:25 · A live slice.** Run `npm run tick`, or show the **Desk** tab.
- The sizing chain shows each cap and which one binds.
- The guards show green or red, each with its evidence.
- The local-exec ledger row shows the atomic transaction: spend, swap, burn, memo. Read out the burned amount and the premium vs arrival.

**1:25–1:55 · Refusals.**
1. **Data refusal.** In the **Ledger** tab, open a SKIP or WAIT row and read its reason (in the checked-in run, R2 "round-trip 55.9% of volume" on PUMP; watchlist pools show R0 "data is stale" refusals). Its evidence hash is in that hour's Merkle root, onchain.
2. **Onchain refusal.** In the controls run, the executor tries to spend more than the cap that's left. Squads rejects it with `SpendingLimitExceeded`. The executor then tries to pay itself, and that fails with `InvalidDestination`. Click through to both failed transactions on the devnet explorer: the program logs show the Squads error. "Even with the executor key stolen, it can only push at most the cap to the venue, never to itself." (In this build the venue is a stand-in the desk also signs for; see the blast radius.)

**1:55–2:35 · Are the numbers right?** Open the **Backtest** tab.
- Read the warning card first. The headline (cheaper than TWAP in 14/20) is mostly a 48% falling market, and 6 pools never let Harbor buy at all (the Forced column at 100%).
- What it does support: the premium rule halves the spend in reverted spikes (by design, and at about 57 bps on detrended paths). With the trend removed Harbor is cheaper than TWAP in only 4 of 14 pools. A same-dollars timing comparison looked good but wins just as much on random paths, so we show the null and claim nothing. At $10k/day the caps cost money, which is why `npm run mandate` checks feasibility first.
- "We preregistered it, ran it, and report what it says, including where it doesn't flatter us."

**2:35–3:00 · Kill switch and close.**
- In the controls run, a member removes the spending limit, and the desk's next decision is `HALT`.
- `npm run verify` re-derives every decision from stored CoinGecko data.
- "CoinGecko data decides every slice, and Squads caps every dollar onchain. Every buy and every refusal gets a receipt."

## Limits (read before trusting it)

- **Simulated swap leg.** The local and devnet swap uses a stand-in venue priced from live mainnet reserves, not a real AMM. Fill prices in the desk ledger are modeled.
- **Backtest fills are modeled too.** Fills are at the next candle open, plus the CPMM premium, plus decaying displacement from our own buys. Pool depth is reconstructed from the current snapshot under a constant-L assumption, with a turnover floor for collapsed pools. Results are only as good as that model; the sensitivity grid in RESULTS.md shows how much they move.
- **Keyless R1 is weaker.** Without the Analyst key, LP pulls are inferred from reserve snapshots rather than read from liquidity events.
- **R2 sees at most the last 300 trades.** On a busy pool that can be well under an hour. The pass reason says how many minutes it judged on, and under 10 minutes R2 can't check (so the slice is skipped).
- **Local memos are not checkable later.** In local mode the chain lives inside the desk process, so `verify` can check that each memo text carries its evidence hash but not that it landed. On devnet every memo has an explorer link.
- **The onchain cap reading is taken as recorded.** `verify` re-derives every decision from the cap reading stored with it and checks the reading never exceeds H, but in local mode it cannot re-read the spending limit afterwards. On devnet the limit account is public and can be checked against the explorer.
- **R0's snapshot age is our own fetch time.** The pool endpoint carries no update time, so R0's freshness test really rests on the newest candle's age.
- **An R5 pause doesn't lift itself.** If the mint or freeze authority changes, the desk pauses. It resumes only when the multisig approves a new mandate with the new authorities (a new mandate hash, so a new state and ledger).
- **The backtest shows no price edge.** Its favourable headline is mostly drift, it finds no timing skill, and at large budgets the caps cost money. What Harbor offers is control and an audit trail: limits it can't exceed, refusals with evidence, and every decision re-derivable. See "What it found" above.
- **No price support.** A buyback desk can't make a token go up. Harbor measures and constrains how the money is spent.

## Data attribution

Market data from [CoinGecko](https://www.coingecko.com/) and [GeckoTerminal](https://www.geckoterminal.com/).

## License

MIT
