# Harbor

**Harbor runs a Solana project's token buyback on fixed rules.** CoinGecko market data sizes every purchase and blocks buys into pulled liquidity, concentrated volume or price spikes. A Squads multisig spending limit caps the daily spend onchain and can pay only a program that burns what it buys. Every buy and every refusal leaves an onchain receipt that anyone can re-check.

Entry for the CoinGecko × Superteam *Long Tail* hackathon, Trading & Financial Markets track.

[![Harbor demo video (2 min)](https://img.youtube.com/vi/h6My5eeZe-s/maxresdefault.jpg)](https://youtu.be/h6My5eeZe-s)

**[Demo video (2 min)](https://youtu.be/h6My5eeZe-s)** · [Submission answers](docs/SUBMISSION.md) · [Backtest results](results/RESULTS.md) · [Live devnet run](#a-live-desk-run-through-the-burner) · [Limits](#limits-read-before-trusting-it)

> Harbor promises **execution quality you can check**, not price support. Each slice comes with what you paid against the market, how much supply you removed, and what the desk refused to buy and why.

### How it works

```
every 15 min   CoinGecko onchain API ──► 8 rules (fail closed) ──► 7 caps, smallest wins ──► BUY / SKIP / WAIT
                pool · candles · trades · token info

one BUY        Squads spendingLimitUse ──► Harbor burner ──► Meteora DAMM v2 swap ──► burn all ──► memo(evidence hash)
               (executor signs alone; capped per day; pays only the burner)           one atomic transaction

every hour     Merkle root of every decision, refusals included ──► memo onchain

anyone         npm run verify  ──► re-derives every decision from the stored CoinGecko data; --onchain re-reads the chain
```

### Screenshots

| | |
|---|---|
| ![The Desk tab: onchain cap left, spend, tokens burned, refusals, hourly Merkle roots and the latest decision](docs/img/desk.png) | ![One BUY decision: every rule's evidence and the seven caps, the smallest of which sized the slice](docs/img/decision.png) |
| **Desk** (`npm run web`): what's left under the onchain cap, buys / refusals / waits, hourly roots, and the latest decision with every rule's reading. | **One decision** (Ledger tab): the eight rules on CoinGecko data, then the seven caps; the smallest one ($2.36) is the slice. |
| ![Onchain controls on devnet: overspend, wrong destination, venue drain and kill switch, each a failed transaction kept onchain](docs/img/controls.png) | ![Solana Explorer logs of one devnet buy: Squads spending limit, then the burner swapping through Meteora DAMM v2 and logging bought = burned](docs/img/buy-and-burn.png) |
| **Onchain controls**: the cap, the destination lock, a drain attempt and the kill switch, each refused on devnet in a public transaction. | **One buy on Solana Explorer** (devnet): spending limit → burner → DAMM v2 swap → burn, with `bought=460424367 burned=460424367` in the burner's log. |

### Judge quickstart

Node 20+, no keys or wallet. The first run fetches two program builds from mainnet; about two minutes in all.

```bash
npm install && npm test && npm run verify -- --state examples/desk-devnet-burner && npm run devnet:controls && npm run fork && npm run web
```

- `npm test`: the guard, sizing, chain, program, mainnet-fork, backtest and verify tests (116 of them).
- `verify` re-derives a live desk run on Solana devnet that settled through the burner, the program a mainnet treasury would pay (`examples/desk-devnet-burner`: a PUMP mandate, 11 decisions over about 2¼ hours on 11 Dec 2026). It made 4 buys, each one transaction in which the Squads spending limit paid Harbor's burner, which bought test tokens from a Meteora DAMM v2 pool on devnet and burned all of them. It also made 7 refusals: 3 stopped by the onchain floor, 2 for stale data, 2 for concentrated volume. `verify` checks each decision against the CoinGecko data stored with it, every hourly root, and each cap reading against the one before. Add `--onchain` to re-read the run from devnet (the spending limit, every memo, every buy and burn to the atomic unit), or `--market` to re-fetch its inputs from CoinGecko and Solana mainnet (on this run: 32,901 candles equal both ways, 764/764 trades found). Both read public endpoints, which rate-limit: expect a minute or two of retries.
- `devnet:controls` runs locally, no wallet needed (add `-- --devnet` with a funded payer for the real chain): the onchain controls in LiteSVM against the mainnet Squads v4 build and Harbor's venue program: the cap, the destination lock, a drain attempt and the kill switch. The same controls ran on devnet; [the transactions are linked below](#how-solana-is-used).
- `fork` runs the mainnet path: Harbor's burner buying from a real Meteora DAMM v2 pool (its program and accounts copied from mainnet) and burning what it bought, paid by a Squads spending limit. See [below](#the-mainnet-path-on-a-fork).
- `web` opens the dashboard at http://localhost:4173. Start with **Desk**, then **Ledger**, **Onchain controls** and **Backtest**. The [demo video](https://youtu.be/h6My5eeZe-s) walks through it.

---

## Who it is for

This is for the treasury or ops lead at a small-to-mid Solana project that has publicly committed to buy back its token. Today they do one of three things:

- click "swap" from the multisig once a day,
- hand USDC to an opaque market maker, or
- run an ad-hoc bot that holds a hot key and has no cap.

Harbor gives them three things in place of that:

1. **A hard cap the bot cannot exceed, paid only into a buy-and-burn program.** The executor key is not a multisig member. It can only call `spendingLimitUse` on a Squads v4 spending limit: one USDC mint, a daily period, and one destination, a Harbor program that can only buy and burn: on mainnet the **burner**, which swaps through one pinned Meteora pool and burns what it bought; on devnet, the same burner buying from a DAMM v2 pool of test mints ([one live desk run](#a-live-desk-run-through-the-burner)), or the **venue**, an immutable test pool that burns test tokens for whatever USDC it receives (the earlier runs). Neither has a withdraw. A fully compromised desk can only make the treasury buy and burn at the pool's price, at most twice the daily cap across a period boundary (see [the blast radius](#blast-radius)). It can never pay itself.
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
3. **The venue.** On mainnet: the **burner** ([`programs/harbor-burner`](programs/harbor-burner), Anchor), which swaps through one pinned real pool by CPI and burns what it buys ([proven on a mainnet fork](#the-mainnet-path-on-a-fork) and [deployed immutable on devnet](#the-burner-on-devnet), where [a live desk run settled through it](#a-live-desk-run-through-the-burner); not on mainnet). On local, and in the earlier devnet runs: the **venue program** ([`programs/harbor-venue`](programs/harbor-venue), Anchor): a constant-product pool owned by a PDA, with fixed starting reserves and fee, a permissionless `swap_and_burn` that prices the USDC that arrived since its last call and burns that many tokens from its own inventory, and no withdraw instruction and no admin. On devnet it is deployed **immutable**, and `devnet:controls` checks the deployed bytes equal the committed build before it runs.
4. **One slice is one atomic transaction, signed by the executor alone:**
   - `spendingLimitUse` (vault → the pool's USDC account; the executor never holds USDC)
   - `swap_and_burn` (the pool burns what the USDC buys; `min_out` is the market floor: this size at the live pool's mid, less the slippage R6 approved)
   - `memo` with `harbor:v1|m=<mandate>|s=<sliceId>|a=BUY|usd=<size>|e=<evidenceHash>`

   If any step fails, nothing moves.
5. **Refusals are onchain too.** SKIP, WAIT and PAUSE get a memo of their own. Each hour, a memo commits the Merkle root of every decision in that hour.
6. **Tested against the mainnet Squads v4 bytes and the venue program** ([`test/controls.test.ts`](test/controls.test.ts), reports in [`web/data`](web/data)): an overspend, a payment anywhere but the venue, the executor taking the pool's USDC, and a floor the pool can't meet all fail; a burn shrinks supply by exactly what the pool quoted; `RemoveSpendingLimit` halts the desk; the limit resets after a day.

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
- Without one, in **LiteSVM** on the Squads v4 program bytes read from **mainnet**, the build real treasuries use. They are read once from the public RPC, cached, and compared with a sha256 pinned in [`src/chain/chain.ts`](src/chain/chain.ts). Real signatures, real program errors, no network after the first run.
- **Nothing here signs a mainnet transaction or touches real funds.**

### The mainnet path, on a fork

The burner ([`programs/harbor-burner`](programs/harbor-burner)) is what the spending limit pays on mainnet. `npm run fork` runs it in LiteSVM on Meteora DAMM v2's real program bytes (pinned sha256 `967ff9fb…`) and the real MET/USDC pool's accounts as they were at one mainnet slot (committed in [`programs/harbor-burner/fork/met-usdc.json`](programs/harbor-burner/fork/met-usdc.json), with CoinGecko's view of the pool at that moment), with a Squads v4 treasury whose spending limit pays only the burner. Report: [`web/data/fork.json`](web/data/fork.json).

- A $5 slice, signed by the executor alone: $5 out of the vault, $5 into the real pool's USDC vault, 29.45 MET bought and burned; the mint's supply fell by exactly that.
- The fill was 101.0 bps over the pool's own spot price (its base fee is 100 bps). Harbor's impact model on CoinGecko's reserves predicted 101.1 bps. At $5 that is almost all fee (the model's impact term is 1 bp), so the fork also quotes larger sizes on the same pool state: $1,000 costs 108 bps on the real pool against 113 modeled, $8,694 (1% of the USDC side) 163 against 202, $43,471 (5%) 409 against 606. DAMM v2 concentrates liquidity, so the pool is deeper than a constant-product pool with the same reserves; Harbor's model overstates impact on it and sizes conservatively.
- A floor above what the pool gives fails the whole slice with DAMM v2's own `ExceededSlippage`; any other pool fails `ConstraintAddress`; the cap and the destination lock still hold.

It is not deployed on mainnet, and nothing is signed there. Running it for real needs a treasury that wants it, and a decision about what sets `min_out` onchain (see the blast radius).

### The burner on devnet

`npm run devnet:burner` runs the same path on a public chain. The burner is deployed on devnet as [`HkgMWJrW…`](https://explorer.solana.com/address/HkgMWJrWGePRBj5Jb4NJHSVDYErpMeinA6ubwsdYstNs?cluster=devnet), **immutable** and byte-for-byte the committed `harbor_burner.so` (sha256 `f7061c65…`). Devnet has no MET, so it buys from a [full-range DAMM v2 pool](https://explorer.solana.com/address/58f2Ttzu7DJzQuVpsC8rDLb6p5eSX9dG9gDQtfnURsLv?cluster=devnet) of two test mints on devnet's Meteora DAMM v2 program ([created](https://explorer.solana.com/tx/FkCeyPZM9FCDz7bAxkBMTPoQdErY6wynnzmc5MevtxYQ3h6Q7ptuRT9U11r9ne2yGkN84ZUGxCpPwP8oSAEMiGJ?cluster=devnet) at MET/USDC's price with its 100 bps fee). The [spending limit](https://explorer.solana.com/address/G88z5RywQui47re7GrjVwNdDbEhYnx577jA4eWU9g9bx?cluster=devnet) ($30/day) pays only the burner. Report: [`web/data/burner-devnet.json`](web/data/burner-devnet.json).

- [One slice](https://explorer.solana.com/tx/21hnFU6M341yn2TfammqCgx3FNYUQA7BJgTVDAz6MU4aian196q8QpWGZZaaunwMFc7bq6fewsiwSV6R4amKMWsf?cluster=devnet), signed by the executor alone: $5 out of the vault, 29.46 tokens bought from the pool and burned, 103.5 bps over the pool's spot against 103.5 modeled (a full-range pool is constant-product).
- Refused onchain, each sent without preflight so the failure is public: [a floor above the pool's output](https://explorer.solana.com/tx/4PAZpLpM6JErbg9mRCTNdJp4ZqJEmFbhbQm6SGWgDZeH1o7JeTYfVy31QAGs1mohppodc4nzj1ScAH2wY7j7uLt8?cluster=devnet) (`ExceededSlippage`, from DAMM v2), [any other pool](https://explorer.solana.com/tx/2fF6m8ebobuxjQA9Z61y1BA7RtM2v7bLceMBBghZoNwTAUcC8fPvuei7N73NXE8d1P4aUJ4sm9TRpzkKYVG6Sh2G?cluster=devnet) (`ConstraintAddress`), [more than the cap left](https://explorer.solana.com/tx/21MyVnc2Ji8n7gkFCs5D7ZNPyPneNZdqg5kpFzYp6rWfFqfULxaGjZxXbZKd3Q4JVScMXUTkjGuKN9HkwchS2mdy?cluster=devnet) (`SpendingLimitExceeded`), [paying the executor](https://explorer.solana.com/tx/6ZYi2VFwKDpUFpzjwKqHQApEh1fL8UY9ihZ2NjEnHk7TTATw4zkVzoFPhZ3DjZpq8TaRC7deaBgXamAz8DXPB3T?cluster=devnet) (`InvalidDestination`).

### A live desk run through the burner

`npm run desk -- --exec devnet --settle burner` runs the desk loop on devnet with the burner as its only destination. [`examples/desk-devnet-burner`](examples/desk-devnet-burner) is one such run under the PUMP mandate ($200/day, $300 cap), from 12:41 to 15:00 UTC on 11 Dec 2026. Each decision used PUMP's live CoinGecko data. The burner bought from a [full-range DAMM v2 pool of test mints](https://explorer.solana.com/address/DVEDLxXaYLMZPiXKbonDekLsf3NuYA73JDvVJuAbLEX8?cluster=devnet), [created](https://explorer.solana.com/tx/2hZi6bXVptHZJfYbdhL2SAytKMdCNZmAy1bh1kLRGyCQwXsfAAREZiQWnazppN7QzX86wtMMzu8svutaPbjhARP5?cluster=devnet) at PUMP's live price ($0.0023543) with the live pool's 30 bps fee. The [spending limit](https://explorer.solana.com/address/2HEJzXiWWph2ny1hnZyZUvUvmwuJv2qwfSAEyLhkaEo4?cluster=devnet) pays only the burner.

- **4 buys**, $6.55 in all, 2,772.31 test tokens bought and burned. [One of them](https://explorer.solana.com/tx/3LS1cyUsPKkcgRyD59ncZXbPQPErXmHJdvsXpU4qhJnzJDDZhdDDxbW8uJTJyhPy4YshmXAxVLGVHE3oxVQU6Qip?cluster=devnet), signed by the executor alone, runs `spendingLimitUse` → the burner → DAMM v2 swap → burn → memo. `verify --onchain` checks each buy against the chain: the vault's USDC and the tokens out of the pool to the atomic unit, nothing left with the burner, and the burner's own log showing it burned everything it bought.
- **3 refused by the floor.** PUMP fell 1–3% after the start, and the test pool doesn't follow it: devnet has no arbitrageurs, so its price moves only with Harbor's buys. Each later slice's `min_out`, computed from CoinGecko's live price, asked for more tokens than the pool would give. DAMM v2 refused it with `ExceededSlippage`, nothing moved, and the desk memoed the decision as a SKIP ([one](https://explorer.solana.com/tx/4uS3Yr32AxkcdettjaV1E8dr3zSrxCMnkAVi8TapVoua7AfM1Vkhfxfk5SRBLPmXrHcWkAKbiV7RjR7NUiUZNtgZ?cluster=devnet)). On mainnet the pool is the market, so the floor stops a slice only when the pool is worse than CoinGecko's price by more than the approved slippage.
- **4 refused by the rules:** 2 for stale data (R0), 2 because one wallet made 37% and 48% of buys (R2).
- **4 hourly roots**, [the first](https://explorer.solana.com/tx/E5j4FvVbAGytwUbTzaJgFkq3rqJvVGEJ6pfdmdT42AuoEMJ2GJ9jRTVADTFK33hQVC1noF8ykQHxgVSyR3HaZmm?cluster=devnet) over its two buys.

The desk kept running after 15:00, but the machine running it slept from 15:10 to 18:24 UTC. It made five more decisions: 2 more floor refusals, then, after waking, 3 refusals for round-trip volume (R2). The 16:00 root landed at 18:24, outside the window `verify` allows. From the chain alone, a root that late looks the same as one written afterwards. So the checked-in example stops at the last root `verify` accepts, rather than loosening the check. The five later decisions are still on devnet, each with its own memo from the same executor.

### Blast radius

What a stolen executor key can do:

- Squads resets a daily limit on its own clock: one day after `lastReset`, not at midnight UTC. A thief who drains the remaining cap just before a reset and the fresh H just after can therefore move **2 × H within a few minutes**. The destination rule only bounds where it goes.
- The destination is the venue program's pool. What reaches it can only be priced on its curve and burned: it has no withdraw, no admin, and on devnet no upgrade authority. So even a fully compromised desk *server* can only make the treasury buy and burn up to 2 × H at the pool's price. It can't pay itself, and it can't take what the pool received (shown onchain: owner does not match).
- On devnet the pool trades test tokens; its reserves start at the live pool's (from CoinGecko) and then move only with Harbor's own buys, so it isn't the real market. On mainnet the destination is the burner, which swaps through one pinned real pool: a stolen key could still set a low `min_out` and sandwich its own buys, so up to 2 × H could be lost to price impact, but the key never receives USDC or tokens.
- Squads checks the destination's owner, not that the token account is the canonical one. A thief could send USDC to some other token account the venue or burner owns, which no instruction ever reads, so up to 2 × H could be stranded there. Lost, not stolen.
- Routing through Jupiter from the executor's own wallet would mean naming the executor as the destination. That is simpler, but then a thief can keep up to 2 × H. Harbor does not do that.

## The rules

All rules fail closed: if the data to check a rule is missing or stale, the rule returns `CANT_CHECK` and the slice is skipped. They are listed in the order the desk checks them: PX sizes the slice, so it comes before the rules that judge that size, and R4 is last because it needs a quote for the final size.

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

Requires Node 20+. Everything below works **without any API key**; the quickstart above covers install, tests, `devnet:controls`, `fork` and the dashboard.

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

**The desk.** Each tick it makes a live decision, runs an atomic slice through Squads in LiteSVM, and writes a memo for every decision plus an hourly Merkle root:

```bash
npm run desk -- --exec local --ticks 8
```

`--exec fork` settles each BUY on a mainnet fork instead: just before the slice, the pool's accounts are re-read from mainnet (read-only), and the slice runs through the burner and the real DAMM v2 program on them. It needs a DAMM v2 USDC pool (`npm run mandate -- --token METvsvVRapdj9cFLzq4Tr43xK4tAjQfwX76z3n6mWQL --budget 20 --write --out state/mandates/met-20.json`, then `--mandate state/mandates/met-20.json`).

One decision per 15-minute slot is the design, so 8 ticks take about two hours (`--interval 60` makes them a minute apart, but each one is then a new slot of the same mandate, so it shows decisions, not a realistic day). With a funded devnet payer, `--exec devnet` runs the same desk on Solana devnet.

**Checked-in runs**, each with its raw evidence (about 550 KB per decision) so `verify` works on a fresh clone; the dashboard shows them:

- [`examples/desk-devnet-burner`](examples/desk-devnet-burner): 11 decisions on devnet that settled through the burner, the mainnet path ([details above](#a-live-desk-run-through-the-burner)): 4 buys bought from a DAMM v2 pool and burned, and 3 slices the onchain floor refused. `npm run verify -- --state examples/desk-devnet-burner --onchain` re-reads all of it: the limit, 11/11 memos, 4/4 roots, and each buy and burn to the atomic unit.
- [`examples/desk-devnet`](examples/desk-devnet): 11 decisions on Solana devnet under a PUMP mandate, settled on the venue ($200/day, $300 cap). Six buys, each one transaction through the [spending limit](https://explorer.solana.com/address/GmqcPizAuAXrLDhc8HmkPXtYArqiyH69Nbt1We8eCbbZ?cluster=devnet) into the venue ([one of them](https://explorer.solana.com/tx/3CuMfxnBVPRsEAETMRHYBvNDF6YBmmjWSdpxhkstLno6xPZkE3p2XemHU2MGMAYsmJvodX2hSayKa1LEg6NrcZcm?cluster=devnet)), and five refusals with their own memos ([R2: one wallet was 47.3% of buys](https://explorer.solana.com/tx/3BXbJQoCSN1vTWhfperRH88LDXZ8jsoxTj6tsXiU1MfV3vq8ApX9RQb67dpE25pKCxFMFcWpjwDZH3HdqRmCUT5C?cluster=devnet)), plus [hourly roots](https://explorer.solana.com/tx/32vB8YhmCE8CZrgSbyCV97q7thGEz8xJB8fo19d687VKVorkc327ymRQwBPwDKWcAvzBSGrxtTkpHYJYtp1RiYsw?cluster=devnet). `npm run verify -- --state examples/desk-devnet --onchain` re-reads all of it from devnet: the limit, 11/11 memos, 4/4 roots, and the six buys to the atomic unit.
- [`examples/desk-devnet-codec`](examples/desk-devnet-codec): 12 decisions on devnet under a $20/day mandate for CODEC, a thinner pool ($172k reserve). It never bought: 4 waits (slices under the $1 minimum), 3 refusals because Jupiter's route was 54–72 bps worse than CoinGecko's model, 3 for concentrated volume, 1 for stale data, and one BUY at 08:30 that the market floor stopped: the devnet venue would have burned fewer tokens than the live price allows, so the transaction failed in simulation and nothing was sent. That decision has no memo (its hourly root still commits it); the desk now memos such a SKIP on its own.
- [`examples/desk-pump`](examples/desk-pump): an earlier 10-decision run on PUMP in LiteSVM (2 buys, two R2 refusals at 45.1% and 55.9% round-trip volume, one R2 "can't check", 5 waits). Its stored inputs pass `--market`: 29,907 candles equal to CoinGecko's, 1,973/1,973 trades found on mainnet.

**Re-derive every decision** from the stored inputs and check hashes, memos, roots and the context carried between decisions. Tampering tests are in [`test/verify.test.ts`](test/verify.test.ts):

```bash
npm run verify -- --state state/desk-local
```

**Shadow watchlist.** The same rules in paper mode on several pools at once; every refusal is stored with its evidence:

```bash
npm run watch -- --rounds 1
```

**Is the impact model right?** Compares the constant-product premium against Jupiter quotes, read-only:

```bash
npm run calibrate
```

**Dashboard.** `npm run web` shows the checked-in runs; `npm run web -- --live` shows your own runs and reports in `state/`.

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
src/cli       mandate, tick, desk, watchlist, calibrate, doctor, devnet-controls, devnet-burner, fork, verify, backtest-fetch, backtest-run, web
prereg/       preregistration (committed before the window data was fetched; amendments dated)
results/      backtest output
web/          dashboard (static; served by src/cli/web.ts)
examples/     checked-in desk runs with their raw evidence (verify works on a fresh clone)
test/         vitest suite: rules, sizing, chain controls, programs, fork, backtest, verify tampering
docs/         submission answers, README screenshots
```

## Demo video

[Two minutes on YouTube](https://youtu.be/h6My5eeZe-s): one real decision, one buy inside its devnet transaction (bought = burned), the refusals, the onchain controls, the backtest's honest result, and `verify --onchain`. Every screen in it is the dashboard or Solana Explorer on devnet.

## Limits (read before trusting it)

- **The burner trades on Meteora DAMM v2 USDC pools only.** It CPIs into one program, and the spending limit pays USDC. The checked-in PUMP mandate trades on a PumpSwap pool, and 15 of the 20 backtest pools are quoted in SOL, so on mainnet those would need another route (a PumpSwap CPI, or a SOL leg) that isn't built. The devnet burner run uses the PUMP mandate only because its DAMM v2 pool is made there from test mints; the earlier runs settle on the venue, which takes any pair.
- **The venue is a test pool, not a buyback venue.** On local and devnet the spending limit pays Harbor's venue program, which burns test tokens on its own constant-product curve. Its reserves start at the live pool's and then move only with Harbor's buys, so its fills are recorded as *settlement*, not as market prices. The receipt's price comes from the live market at decision time: the pinned pool's price for that size on its live reserves, against the mid of the same snapshot. Jupiter's best route across all pools is shown beside it but isn't reachable, since the spending limit pays one pool. It isn't a market: its reserves are virtual, the tokens it burns were minted into it in advance, and the USDC it receives stays there. The mainnet version is the burner, which buys from the real pool; it is proven on a mainnet fork and deployed on devnet, where a live desk run settled through it against a test-mint DAMM v2 pool, but not on mainnet, so no live run has bought a real token. See [`programs/harbor-venue`](programs/harbor-venue#what-it-is-not).
- **The devnet DAMM v2 pool doesn't follow the market.** It starts at the live pool's price and fee, then moves only with Harbor's buys, since devnet has no arbitrageurs. When the live price falls below it by more than the approved slippage, the floor refuses every slice (3 times in the checked-in burner run); when the live price rises above it, the burner's fills look cheaper than the market. The receipt prices every buy on the live market either way.
- **Backtest fills are modeled too.** Fills are at the next candle open, plus the CPMM premium, plus decaying displacement from our own buys. Pool depth is reconstructed from the current snapshot under a constant-L assumption, with a turnover floor for collapsed pools. Results are only as good as that model; the sensitivity grid in RESULTS.md shows how much they move. The plan fixed a 30 bps fee for every pool. Reading the seven Meteora DAMM v2 pools' accounts on 11 Dec 2026 shows base fees of 25, 50, 100, 120, 200 and 600 bps, and 4,500 bps on one collapsed pool still in a launch fee schedule (PumpSwap fees were not checked onchain). A fee proportional to spend costs every strategy the same on the same dollars, so the comparisons between strategies stand, but absolute cost figures understate those pools. Live mandates now read a DAMM v2 pool's fee from its account when CoinGecko doesn't list one.
- **Keyless R1 is weaker.** Without the Analyst key, LP pulls are inferred from reserve snapshots rather than read from liquidity events.
- **R2 sees at most the last 300 trades.** On a busy pool that can be well under an hour. The pass reason says how many minutes it judged on, and under 10 minutes R2 can't check (so the slice is skipped).
- **Local memos are not checkable later.** In local mode the chain lives inside the desk process, so `verify` can check that each memo text carries its evidence hash but not that it landed. On devnet, `verify --onchain` re-reads every memo and hourly root from the chain.
- **Stored inputs are checked against the market only with `--market`, and only partly.** Offline, `verify` proves each decision follows from its stored inputs, but an operator who edited those inputs and recomputed every hash would still pass. `verify --market` re-fetches each decision's settled 1-minute, 15-minute and hourly candles from CoinGecko and compares them both ways (edited, invented or dropped candles all show), and looks up every stored trade's signature on Solana mainnet, checking block time and wallet for a sample. On the PUMP run: 29,907 candles equal field for field, 1,973/1,973 trades found. It does not re-check trade sizes and sides (which R2 weighs), liquidity events (R1) or the pool snapshot, since no source serves reserves as of a past time; an operator could still shade those.
- **Missing slots are listed, not explained.** `verify` lists every slot between the first and last decision that has no decision, since a dropped decision would leave only that gap. The PUMP and devnet runs have one each: slot 083 of the PUMP run (the old scheduler's jitter drifted past it) and slot 033 of the devnet run (a buy that started at 08:14:34 UTC, 14½ minutes into slot 032, confirmed after the slot ended, and the next tick was counted from then). The desk now schedules from the slot a tick started in, and decides at once if a slow tick spilled into the next slot.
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

[MIT](LICENSE)
