# Harbor

**A buyback desk for Solana project treasuries that runs on fixed rules.** A Squads spending limit caps its daily USDC onchain. CoinGecko volume and VWAP set the size of every slice. It won't buy right after liquidity is pulled, into volume concentrated in a few wallets, or into a price spike. The cap pays only an immutable program that burns what it buys, and every buy and every refusal is recorded onchain.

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
npm run fork
```

```bash
npm run web
```

- `npm test` runs the guard, sizing, chain, venue-program, mainnet-fork, backtest and verify tests (106 of them).
- `verify` re-derives a real 10-decision run on PUMP from its stored CoinGecko data: 2 buys, two R2 refusals for round-trip volume (55.9% and 45.1%), every hourly root, and each cap reading chained to the one before.
- `devnet:controls` runs the onchain controls in LiteSVM against the pinned mainnet Squads v4 program and Harbor's venue program (its report goes to `state/`; the repo stays clean): the cap, the destination lock, a drain attempt on the venue and the kill switch. The same controls already ran on Solana devnet; [the transactions are linked below](#how-solana-is-used).
- `fork` runs the mainnet path on a mainnet fork: Harbor's burner program swapping through a real Meteora DAMM v2 pool (its program bytes and accounts copied from mainnet) and burning what it bought, paid by a Squads spending limit. See [below](#the-mainnet-path-on-a-fork).
- `web` opens the dashboard at http://localhost:4173. Follow the demo script below: **Onchain controls**, then **Desk** and **Ledger**, then **Backtest**.
- Optional, needs network: `npm run verify -- --state examples/desk-pump --market` checks the stored inputs themselves: each decision's settled 1-minute, 15-minute and hourly candles re-fetched from CoinGecko, and every stored trade's signature on Solana mainnet.

---

## Who it is for

This is for the treasury or ops lead at a small-to-mid Solana project that has publicly committed to buy back its token. Today they do one of three things:

- click "swap" from the multisig once a day,
- hand USDC to an opaque market maker, or
- run an ad-hoc bot that holds a hot key and has no cap.

Harbor gives them three things in place of that:

1. **A hard cap the bot cannot exceed, paid only into a buy-and-burn program.** The executor key is not a multisig member. It can only call `spendingLimitUse` on a Squads v4 spending limit: one USDC mint, a daily period, and one destination, Harbor's venue program, an immutable pool that burns tokens for whatever USDC it receives and has no withdraw. A fully compromised desk can only make the treasury buy and burn at the pool's price, at most 2 × H across a period boundary (see [the blast radius](#blast-radius)). It can never pay itself.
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
   - destinations = [the venue pool] (not the executor)

   The config transaction also carries a Memo-program copy of that memo, so it reads on the explorer.
3. **The venue.** On mainnet: the **burner** ([`programs/harbor-burner`](programs/harbor-burner), Anchor), which swaps through one pinned real pool by CPI and burns what it buys ([proven on a mainnet fork](#the-mainnet-path-on-a-fork), not deployed). On local and devnet, where test tokens have no market: the **venue program** ([`programs/harbor-venue`](programs/harbor-venue), Anchor): a constant-product pool owned by a PDA, with fixed starting reserves and fee, a permissionless `swap_and_burn` that prices the USDC that arrived since its last call and burns that many tokens from its own inventory, and no withdraw instruction and no admin. On devnet it is deployed **immutable**, and `devnet:controls` checks the deployed bytes equal the committed build before it runs.
4. **One slice is one atomic transaction, signed by the executor alone:**
   - `spendingLimitUse` (vault → the pool's USDC account; the executor never holds USDC)
   - `swap_and_burn` (the pool burns what the USDC buys; `min_out` is the market floor: this size at the live pool's mid, less the slippage R6 approved)
   - `memo` with `harbor:v1|m=<mandate>|s=<sliceId>|a=BUY|usd=<size>|e=<evidenceHash>`

   If any step fails, nothing moves.
5. **Refusals are onchain too.** SKIP, WAIT and PAUSE get a memo of their own. Each hour, a memo commits the Merkle root of every decision in that hour.
6. **Proven guarantees,** run against the mainnet Squads v4 program bytes and the venue program:
   - an overspend by the executor fails with `SpendingLimitExceeded`;
   - a transfer to any other destination, including the executor itself, fails with `InvalidDestination`;
   - the executor trying to take the pool's USDC fails in the token program (owner does not match);
   - a slippage floor the pool can't meet fails the whole slice, and nothing moves;
   - a burn shrinks the token supply by exactly what the pool quoted;
   - `RemoveSpendingLimit` stops the desk on its next tick (`HALT`);
   - the limit resets after a day.

   See [`test/controls.test.ts`](test/controls.test.ts), [`web/data/controls-local.json`](web/data/controls-local.json) and, on devnet, [`web/data/controls-devnet.json`](web/data/controls-devnet.json).

**On Solana devnet** (2026-12-11; report in [`web/data/controls-devnet.json`](web/data/controls-devnet.json)). Every link opens the transaction or account on the explorer:
- the venue program [`2LMJr8o1…`](https://explorer.solana.com/address/2LMJr8o1emaPfXJXXPRAAJ4bNre79MHThFrUaZ5jySff?cluster=devnet), **immutable** (no upgrade authority), byte-for-byte the committed [`harbor_venue.so`](programs/harbor-venue) (sha256 `5e84ec1d240e052f…`, which a rebuild from the source reproduces), and this run's [pool](https://explorer.solana.com/address/62hqxnqegA6wJat1X8upjyyX1jrZiVC5JTZi7U2R2bVz?cluster=devnet), [created](https://explorer.solana.com/tx/4a4igyxBbVVtjLA5tZxVaD534Zpo19QJNioP8221VxjZmp7Mh3ghcMHr6uY6cv49HPFZ7Nczyy6imM42HYugSEW3?cluster=devnet) at PUMP/USDC's live reserves;
- the treasury: [multisig](https://explorer.solana.com/address/DCydNd7SKtGeeMgyYhnJtqr6dQ2KYcKFHsAEQk96nTvt?cluster=devnet), [spending limit](https://explorer.solana.com/address/DBcsCocH4fMCGGfVJkBt1didjWZwnhFFGToyZYsyv5H9?cluster=devnet) ($30/day, member = executor, destination = the pool), added by a config transaction [approved 2/2](https://explorer.solana.com/tx/2vLSA6ks33xjCL8pZF99vkWaLEKTLrsnRkDiAS39AjLnVLmPLrq4ypDU9YMXdjWYPAVUBa6f5XaPbmUJQoKHQT7d?cluster=devnet) whose memo carries the mandate hash, then [executed](https://explorer.solana.com/tx/4SiBvaJCyoaUK49T76KVvdH3p3DdCNgdzWX5xdp5hJnD4CaqPo5zba1woL31z6SSgjy9YedB7iYHp5y1p53wnLra?cluster=devnet);
- [one atomic slice](https://explorer.solana.com/tx/3Lv3f4ceLHP6SvfBe5F8RoUvwENv2Pzy8EeTxZ7X3vo7saTsShrzMUpnW5Kv5E7VPrFoDvHNJ1dpUe9Q12YqWTKg?cluster=devnet), signed by the executor alone: $3.00 of test USDC through `spendingLimitUse` into the pool, `swap_and_burn` burning 1,233 test tokens, and the memo;
- [a rogue overspend](https://explorer.solana.com/tx/5VMq55db7nCbXcrdHL8sY2JXLJhcPsCnZi3cnzgtqsoynZuM77srh96PRg6Sz1uNZSe1ynJfdscDZj5k7kdatGCg?cluster=devnet) of $28 with $27 left: `SpendingLimitExceeded` (Squads error 6026);
- [a payment to the executor itself](https://explorer.solana.com/tx/1wYt1mB9fWKZnHRc8dKaKk1FN96kJzJdLaWFmDXyC8BNfobyXUFoGT46cfucDSNof7E56mkJBFgx2WDiWR5eydq?cluster=devnet): `InvalidDestination` (6025);
- [the executor taking the pool's USDC](https://explorer.solana.com/tx/4iAh3jfFg1xhBJoT5JDVPvPfRDbeCxmAfe6KUDaJ63y2BetRhJGxCezJ1B4KB58TeTHAfQm3uDi5QxqzkKmDB4fk?cluster=devnet): refused by the token program (owner does not match);
- the kill switch, `RemoveSpendingLimit` [approved 2/2](https://explorer.solana.com/tx/3xGwjHmRo1ChVEUu82bEsN44eFBGjLkpoVREgpJobQX2VLUGDN3ZBa1a59NeWc9gu4pyyWzEvviVNc3pVjNCCXpd?cluster=devnet) and [executed](https://explorer.solana.com/tx/2ZiNk8Mbnm2Rbav4rxypTq1mG7Crfm41Da6WfaGSEBcduEiLmB6U9oUccq5agnzDcMmXhib6o3rt1SvAckn7YdQf?cluster=devnet), after which the desk decides `HALT` and [a $1 spend](https://explorer.solana.com/tx/5iMrWENs6GHLPSaFLZxK5ndy1Dc4Rm7ETScny6SUZHwzaJpCfyYdHCZ7BHZAerkM15WYRdRVaFb6qqRZbiEp7yq5?cluster=devnet) fails with `AccountNotInitialized`.

The four refused transactions were sent without preflight, so each refusal is onchain and public, not just a client-side error. Devnet's Squads v4 deployment is a different build from mainnet's (sha256 `97fb2a5c08e5df5e…` against the pinned `dec8d3e0…`), so between this run and the LiteSVM tests the same controls held on two builds. Everything here is devnet SOL and tokens Harbor minted for the test: no real funds.

**Where it runs.**
- With a funded payer (`--devnet`), on devnet, as above.
- Without one, in **LiteSVM** on the Squads v4 program bytes read from **mainnet**, the build real treasuries use. They are read once from the public RPC, cached, and checked against a sha256 pinned in [`src/chain/chain.ts`](src/chain/chain.ts). Real signatures, real program errors, no network after the first run.
- **Nothing here signs a mainnet transaction or touches real funds.**

### The mainnet path, on a fork

The burner ([`programs/harbor-burner`](programs/harbor-burner)) is what the spending limit pays on mainnet. `npm run fork` runs it in LiteSVM on Meteora DAMM v2's real program bytes (pinned sha256 `967ff9fb…`) and the real MET/USDC pool's accounts as they were at one mainnet slot (committed in [`programs/harbor-burner/fork/met-usdc.json`](programs/harbor-burner/fork/met-usdc.json), with CoinGecko's view of the pool at that moment), with a Squads v4 treasury whose spending limit pays only the burner. Report: [`web/data/fork.json`](web/data/fork.json).

- A $5 slice, signed by the executor alone: $5 out of the vault, $5 into the real pool's USDC vault, 29.45 MET bought and burned; the mint's supply fell by exactly that.
- The fill was 101.0 bps over the pool's own spot price (its base fee is 100 bps). Harbor's impact model on CoinGecko's reserves predicted 101.1 bps. At $5 that is almost all fee (the model's impact term is 1 bp), so the fork also quotes larger sizes on the same pool state: $1,000 costs 108 bps on the real pool against 113 modeled, $8,694 (1% of the USDC side) 163 against 202, $43,471 (5%) 409 against 606. DAMM v2 concentrates liquidity, so the pool is deeper than a constant-product pool with the same reserves; Harbor's model overstates impact on it and sizes conservatively.
- A floor above what the pool gives fails the whole slice with DAMM v2's own `ExceededSlippage`; any other pool fails `ConstraintAddress`; the cap and the destination lock still hold.

It is not deployed, and nothing is signed on mainnet. Running it for real needs a treasury that wants it, and a decision about what sets `min_out` onchain (see the blast radius).

### Blast radius

What a stolen executor key can do:

- Squads resets a daily limit on its own clock: one day after `lastReset`, not at midnight UTC. A thief who drains the remaining cap just before a reset and the fresh H just after can therefore move **2 × H within a few minutes**. The destination rule only bounds where it goes.
- The destination is the venue program's pool. What reaches it can only be priced on its curve and burned: it has no withdraw, no admin, and on devnet no upgrade authority. So even a fully compromised desk *server* can only make the treasury buy and burn up to 2 × H at the pool's price. It can't pay itself, and it can't take what the pool received (shown onchain: owner does not match).
- On devnet the pool trades test tokens; its reserves start at the live pool's (from CoinGecko) and then move only with Harbor's own buys, so it isn't the real market. On mainnet the destination is the burner, which swaps through one pinned real pool: a stolen key could still set a low `min_out` and sandwich its own buys, so up to 2 × H could be lost to price impact, but the key never receives USDC or tokens.
- Squads checks the destination's owner, not that the token account is the canonical one. A thief could send USDC to some other token account the venue or burner owns, which no instruction ever reads, so up to 2 × H could be stranded there. Lost, not stolen.
- Routing through Jupiter from the executor's own wallet would mean naming the executor as the destination. That is simpler, but then a thief can keep up to 2 × H. Harbor does not do that.

## The rules

All rules fail closed: if the data to check a rule is missing or stale, the rule returns `CANT_CHECK` and the slice is skipped.

| Rule | Refuses when | Default |
|---|---|---|
| R0 freshness | the newest 1-min candle or pool snapshot is too old | 5 min (1 h in quiet pools) |
| R1 LP pull | net liquidity removed over the last 60 min is a large share of L; one big removal pauses | skip at 10%, pause 24h at a single 25% removal |
| R2 concentrated volume | round-trip share of volume, one wallet's share of buys, too few effective traders, or volume up 3x with no new traders. Can't check (so blocks) when the trades on hand are too few for what the pool reports, or there is no 7-day baseline | 40% / 35% / 5 |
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
         ρ · min(ADTV·h(k), trailing slot volume),   participation, round-trip volume removed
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
- **The market fell.** The median pool fell 48%, and Harbor's caps and premium rule defer spending, so spending later won. On the 14 tested pools the gap measured against the window VWAP (each strategy's average price vs the window VWAP, differenced: mean −371, median −341 bps; the −385 above compares the two average prices directly) splits into caps and deferral −266 (median −12), premium rule −101 (median −170) and guards −4 (median −1). The premium rule's step is itself largely drift: it spends less when the price is above its 7-day VWAP.
- **No evidence of timing skill.** An exploratory comparison with a TWAP spending the same dollars on the same days looked good (Harbor cheaper in 14 of 14, median −62 bps). But it gives Harbor the same edge or more on price paths with every return's sign flipped at random (medians −64 to −105 bps), so the benchmark favours Harbor by construction. We report it and the null side by side, and claim nothing from it.
- **At treasury scale the caps cost money.** At a fixed $10k/day Harbor is cheaper than TWAP in only 8 of 20 (median +1,274 bps, 4 significantly worse). The caps push most of the budget past the window, and the preregistered one-day forced completion then moves thin pools hard. A live desk doesn't force completion, and `npm run mandate` flags such a budget as not feasible before anyone signs.
- **With the trend removed, Harbor is not cheaper.** On the 14 tested pools with each pool's in-window trend taken out (exploratory), Harbor is cheaper than TWAP in only 4 of 14, median +152 bps, largely because the budget it defers is bought after the window. Removing a fitted trend from a crash leaves a residual that the forced completion absorbs, so we read this as inconclusive: no evidence Harbor is cheaper, and no clean evidence it is worse.
- **What the backtest does support is narrower: the premium rule keeps spend out of spikes, at a price.** Harbor spent 2.3% of its tested-pool dollars in reverted spikes vs 4.6% for TWAP. That comes from the premium rule (5.0% with sizing alone, 2.4% with it), which is the rule doing what it says, since a spike is a buy well above VWAP. It holds with the trend removed (2.6% vs 5.4%), and there the rule costs about 57 bps on average. The R3 spike guard and the other guards add about nothing, and R1 (LP pulls) and R2 (concentrated volume) can't be replayed from candles. Their case is the refusals the live desk records, not a backtest number.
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

`--exec fork` settles each BUY on a mainnet fork instead: just before the slice, the pool's accounts are re-read from mainnet (read-only), and the slice runs through the burner and the real DAMM v2 program on them. It needs a DAMM v2 USDC pool (`npm run mandate -- --token METvsvVRapdj9cFLzq4Tr43xK4tAjQfwX76z3n6mWQL --budget 20 --write --out state/mandates/met-20.json`, then `--mandate state/mandates/met-20.json`).

One decision per 15-minute slot is the design, so 8 ticks take about two hours (`--interval 60` makes them a minute apart, but each one is then a new slot of the same mandate, so it shows decisions, not a realistic day). The checked-in `web/data/snapshot.json` (raw evidence in `examples/desk-pump/`) holds a 10-decision run on PUMP (about 2.5 hours on 10–11 Dec 2026, local execution: 2 buys of $1, 3 refusals: two live R2 refusals at 45.1% and 55.9% round-trip volume and one R2 "can't check", 5 waits; `verify` re-derives all 10 and the 3 hourly roots) plus the paper watchlist.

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
src/chain     LiteSVM / devnet chain, Squads treasury, venue-program client, atomic slice, probes, kill switch
programs/     harbor-venue: the devnet buy-and-burn pool; harbor-burner: the mainnet burner (CPI into DAMM v2) + fork snapshot
src/backtest  universe selection, replay engine, report
src/cli       mandate, tick, desk, watchlist, calibrate, doctor, devnet-controls, fork, verify, backtest-fetch, backtest-run, web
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
- A BUY row shows the receipt: the price against the pool's mid (Jupiter quote, or the CPMM on live reserves, both shown), and the atomic transaction that settled it on the venue pool: spend, swap-and-burn, memo.

**1:25–1:55 · Refusals.**
1. **Data refusal.** In the **Ledger** tab, open a SKIP or WAIT row and read its reason (in the checked-in run, R2 "round-trip 55.9% of volume" on PUMP; watchlist pools show R0 "data is stale" refusals). Its evidence hash is in that hour's Merkle root, onchain.
2. **Onchain refusal.** In the controls run, the executor tries to spend more than the cap that's left. Squads rejects it with `SpendingLimitExceeded`. The executor then tries to pay itself, and that fails with `InvalidDestination`. Then it tries to take the USDC the venue pool received, and the token program refuses. Click through to the failed transactions on the devnet explorer: the logs show each error. "Even with the executor key stolen, the treasury can only buy and burn, at most the cap, and the key gets nothing."
3. **The real pool.** Scroll to *The mainnet path, on a mainnet fork*: the same slice through Harbor's burner into the real MET/USDC Meteora DAMM v2 pool (its program bytes and accounts copied from mainnet). 29.45 MET bought and burned, 101.0 bps over the pool's spot, against 101.1 bps predicted from CoinGecko's reserves. "Our cost model, checked against the real AMM program."

**1:55–2:35 · Are the numbers right?** Open the **Backtest** tab.
- Read the warning card first. The headline (cheaper than TWAP in 14/20) is mostly a 48% falling market, and 6 pools never let Harbor buy at all (the Forced column at 100%).
- What it does support: the premium rule halves the spend in reverted spikes (by design, and at about 57 bps on detrended paths). With the trend removed Harbor is cheaper than TWAP in only 4 of 14 pools. A same-dollars timing comparison looked good but wins just as much on random paths, so we show the null and claim nothing. At $10k/day the caps cost money, which is why `npm run mandate` checks feasibility first.
- "We preregistered it, ran it, and report what it says, including where it doesn't flatter us."

**2:35–3:00 · Kill switch and close.**
- In the controls run, a member removes the spending limit, and the desk's next decision is `HALT`.
- `npm run verify` re-derives every decision from stored CoinGecko data.
- "CoinGecko data decides every slice, and Squads caps every dollar onchain. Every buy and every refusal gets a receipt."

## Limits (read before trusting it)

- **The venue is a test pool, not a buyback venue.** On local and devnet the spending limit pays Harbor's venue program, which burns test tokens on its own constant-product curve. Its reserves start at the live pool's and then move only with Harbor's buys, so its fills are recorded as *settlement*, not as market prices. The receipt's price claims come from the live market at decision time: the Jupiter quote when one was recorded, else the CPMM on live reserves, each against the mid of the same snapshot. It isn't a market: its reserves are virtual, the tokens it burns were minted into it in advance, and the USDC it receives stays there. The mainnet version is the burner, which buys from the real pool; it is proven on a mainnet fork but not deployed, so no live run has bought on mainnet. See [`programs/harbor-venue`](programs/harbor-venue#what-it-is-not).
- **Backtest fills are modeled too.** Fills are at the next candle open, plus the CPMM premium, plus decaying displacement from our own buys. Pool depth is reconstructed from the current snapshot under a constant-L assumption, with a turnover floor for collapsed pools. Results are only as good as that model; the sensitivity grid in RESULTS.md shows how much they move. The plan fixed a 30 bps fee for every pool. Reading the seven Meteora DAMM v2 pools' accounts on 11 Dec 2026 shows base fees of 25, 50, 100, 120, 200 and 600 bps, and 4,500 bps on one collapsed pool still in a launch fee schedule (PumpSwap fees were not checked onchain). A fee proportional to spend costs every strategy the same on the same dollars, so the comparisons between strategies stand, but absolute cost figures understate those pools. Live mandates now read a DAMM v2 pool's fee from its account when CoinGecko doesn't list one.
- **Keyless R1 is weaker.** Without the Analyst key, LP pulls are inferred from reserve snapshots rather than read from liquidity events.
- **R2 sees at most the last 300 trades.** On a busy pool that can be well under an hour. The pass reason says how many minutes it judged on, and under 10 minutes R2 can't check (so the slice is skipped).
- **Local memos are not checkable later.** In local mode the chain lives inside the desk process, so `verify` can check that each memo text carries its evidence hash but not that it landed. On devnet, `verify --onchain` re-reads every memo and hourly root from the chain.
- **Stored inputs are checked against the market only with `--market`, and only partly.** Offline, `verify` proves each decision follows from its stored inputs, but an operator who edited those inputs and recomputed every hash would still pass. `verify --market` re-fetches each decision's settled 1-minute, 15-minute and hourly candles from CoinGecko and compares them both ways (edited, invented or dropped candles all show), and looks up every stored trade's signature on Solana mainnet, checking block time and wallet for a sample. On the PUMP run: 29,907 candles equal field for field, 1,973/1,973 trades found. It does not re-check trade sizes and sides (which R2 weighs), liquidity events (R1) or the pool snapshot, since no source serves reserves as of a past time; an operator could still shade those.
- **Missing slots are listed, not explained.** `verify` lists every slot between the first and last decision that has no decision, since a dropped decision would leave only that gap. The PUMP run has one (slot 083: the old scheduler's jitter drifted past it; the desk now picks a random time inside each slot).
- **Cap readings are checked against each other, not re-read.** `verify` chains every recorded cap reading to the one before within a Squads period (the previous reading less the previous fill), so a doctored reading or an unrecorded spend breaks the chain. It can't re-read a local chain afterwards; on devnet, `verify --onchain` also lists every transaction that touched the spending limit and requires each spend to be a BUY in the ledger.
- **One pinned pool can cost more than the best route.** The destination lock needs a fixed venue. On PUMP, Jupiter's best route quoted 56–60 bps cheaper than the pinned PumpSwap pool at $10 to $1,000 ([`results/calibration.json`](results/calibration.json)), more than any effect the backtest measures. Squads allows several destinations, so a later version could allowlist a few pools and pick the cheapest per slice.
- **R2's trader baseline is a lower bound.** It is CoinGecko's 24-hour unique traders ÷ 24. Someone who trades in several hours counts once, so a typical hour has more unique traders than that, and the "volume without new traders" check fires less often than its threshold reads. The rule is part of every recorded decision, so changing it means a new rule version, not an edit.
- **The first day can carry over budget it never had.** A desk started late in a UTC day closes that day with the whole B_d unspent and carries up to C × B_d into the next. The onchain cap still bounds what can leave.
- **The devnet venue's pools are first-come.** A venue pool's address follows from its two mints alone, and whoever creates it sets the reserves and fee. On devnet that is a test-token stand-in; on mainnet the burner pins a real pool instead.
- **R0's snapshot age is our own fetch time.** The pool endpoint carries no update time, so R0's freshness test really rests on the newest candle's age.
- **An R5 pause doesn't lift itself.** If the mint or freeze authority changes, the desk pauses. It resumes only when the multisig approves a new mandate with the new authorities (a new mandate hash, so a new state and ledger).
- **The backtest shows no price edge.** Its favourable headline is mostly drift, it finds no timing skill, and at large budgets the caps cost money. What Harbor offers is control and an audit trail: limits it can't exceed, refusals with evidence, and every decision re-derivable. See "What it found" above.
- **No price support.** A buyback desk can't make a token go up. Harbor measures and constrains how the money is spent.

## Data attribution

Market data from [CoinGecko](https://www.coingecko.com/) and [GeckoTerminal](https://www.geckoterminal.com/).

## License

MIT
