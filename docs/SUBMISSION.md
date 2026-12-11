# Submission draft (Trading & Financial Markets track)

Draft answers for the submission form. Backtest numbers come from `results/RESULTS.md`; onchain links are
devnet transactions recorded by `npm run devnet:controls -- --devnet`.

## Project name and one-line pitch

**Harbor**: a buyback desk for Solana treasuries that buys on fixed rules, burns what it buys, and records
every buy and every refusal onchain. CoinGecko data sizes and vetoes each slice; a Squads spending limit caps
every dollar.

## What role does the CoinGecko API play?

CoinGecko data makes every decision. Each 15-minute slot the desk reads the pool, 1-minute, 15-minute and
hourly OHLCV, recent trades and token info from the CoinGecko onchain API. From those it:

- **sizes the slice**: a volume-profile schedule tilted by the premium over the 7-day VWAP, capped by
  participation in volume with round trips removed, by impact computed from the pool's reserves, and by the day's
  budget;
- **refuses** when liquidity was just pulled (`liquidity_events` with the Analyst key, reserve history
  without), when volume is concentrated in few wallets (round trips, one dominant buyer, few effective traders,
  volume without new traders; on busy pools that is often arbitrage bots, so it is conservative, and the dashboard
  shows how often it refuses per pool), into price spikes, when the token's mint or freeze authority changes, or when the data is stale.
  These refusals are a risk control, not a price edge: the backtest can't replay the LP-pull and concentrated-volume checks,
  and the ones it can replay add about nothing to the average price;
- **records the evidence**: the raw responses each decision was made from are hashed into its onchain memo, so
  `npm run verify` can re-derive every decision, including the refusals.

The same data drives a preregistered backtest on 20 PumpSwap and Meteora DAMM v2 pools, collapsed ones
included. Its headline (Harbor cheaper than TWAP in 14 of 20) is mostly a falling market, and six thin pools
never let Harbor buy at all; the results say both. It finds no timing skill either: a same-dollars comparison
that looked favourable wins just as much on randomized price paths, and we publish that null next to it. At
$10k/day the caps cost money, which is what the pre-trade check is for. With each pool's trend removed, Harbor is
cheaper than TWAP in only 4 of 14 tested pools (median +152 bps), which we read as inconclusive, not a win. What the backtest supports is narrow: the
premium rule halves the spend in reverted spikes, by design and at about 57 bps on detrended paths. The case
for the other guards is the refusals the live desk records. The same data also drives a pre-trade check (`npm run mandate`) that tells a treasury whether its budget can be spent in
its pool at all.

## How does your project use Solana?

- **Squads v4.** The budget sits in a multisig vault. A spending limit, added by a config transaction both
  members approve, lets one executor key move at most H USDC per Squads period (2 × H around a reset), and only to the venue pool. The memo of
  that config transaction carries the mandate's hash.
- **A venue program of our own** (Anchor, [`programs/harbor-venue`](../programs/harbor-venue)): a PDA-owned
  constant-product pool whose permissionless `swap_and_burn` burns tokens for whatever USDC it received. No
  withdraw, no admin, and on devnet [deployed immutable](https://explorer.solana.com/address/2LMJr8o1emaPfXJXXPRAAJ4bNre79MHThFrUaZ5jySff?cluster=devnet), byte-for-byte the committed build. So
  the spending limit's only destination can do one thing with the treasury's USDC: buy and burn.
- **One atomic transaction per slice, signed by the executor alone:** `spendingLimitUse` into the pool →
  `swap_and_burn` with a slippage floor → memo with the evidence hash. If any step fails, nothing moves.
- **Memos for refusals,** hourly Merkle roots of all decisions, and `npm run verify -- --onchain` re-reads them
  from devnet, checks each BUY's amounts to the atomic unit, and flags any spend through the limit the ledger left out.
- **Run on Solana devnet**, against the Squads v4 program deployed there
  ([spending limit](https://explorer.solana.com/address/DBcsCocH4fMCGGfVJkBt1didjWZwnhFFGToyZYsyv5H9?cluster=devnet), [venue pool](https://explorer.solana.com/address/62hqxnqegA6wJat1X8upjyyX1jrZiVC5JTZi7U2R2bVz?cluster=devnet); all transactions in
  [`web/data/controls-devnet.json`](../web/data/controls-devnet.json)):
  - [one atomic slice](https://explorer.solana.com/tx/3Lv3f4ceLHP6SvfBe5F8RoUvwENv2Pzy8EeTxZ7X3vo7saTsShrzMUpnW5Kv5E7VPrFoDvHNJ1dpUe9Q12YqWTKg?cluster=devnet): $3 through the limit, 1,233 test tokens burned by the pool, memo;
  - [overspend](https://explorer.solana.com/tx/5VMq55db7nCbXcrdHL8sY2JXLJhcPsCnZi3cnzgtqsoynZuM77srh96PRg6Sz1uNZSe1ynJfdscDZj5k7kdatGCg?cluster=devnet) → `SpendingLimitExceeded`, a failed transaction kept onchain;
  - [paying the executor itself](https://explorer.solana.com/tx/1wYt1mB9fWKZnHRc8dKaKk1FN96kJzJdLaWFmDXyC8BNfobyXUFoGT46cfucDSNof7E56mkJBFgx2WDiWR5eydq?cluster=devnet) → `InvalidDestination`;
  - [taking the pool's USDC](https://explorer.solana.com/tx/4iAh3jfFg1xhBJoT5JDVPvPfRDbeCxmAfe6KUDaJ63y2BetRhJGxCezJ1B4KB58TeTHAfQm3uDi5QxqzkKmDB4fk?cluster=devnet) → refused by the token program;
  - [`RemoveSpendingLimit`](https://explorer.solana.com/tx/2ZiNk8Mbnm2Rbav4rxypTq1mG7Crfm41Da6WfaGSEBcduEiLmB6U9oUccq5agnzDcMmXhib6o3rt1SvAckn7YdQf?cluster=devnet) → the desk decides `HALT`, and
    [a spend afterwards](https://explorer.solana.com/tx/5iMrWENs6GHLPSaFLZxK5ndy1Dc4Rm7ETScny6SUZHwzaJpCfyYdHCZ7BHZAerkM15WYRdRVaFb6qqRZbiEp7yq5?cluster=devnet) fails.
- **And against the mainnet Squads v4 build** (pinned sha256) in LiteSVM, keyless, in the test suite. Devnet runs a
  different build, so the controls are shown on both. All tokens are test tokens; nothing touches mainnet. The
  devnet venue pool trades test tokens from the live pool's starting reserves.
- **The mainnet path, on a mainnet fork** (`npm run fork`): Harbor's burner program
  ([`programs/harbor-burner`](../programs/harbor-burner)) is the spending limit's destination; it swaps through
  one pinned Meteora DAMM v2 pool by CPI and burns what it buys. In LiteSVM, on DAMM v2's real program bytes
  (pinned sha256) and the real MET/USDC pool's accounts copied from mainnet at one slot: $5 through the cap,
  29.45 MET bought from the real pool and burned (supply down by exactly that), 101.0 bps over the pool's spot
  against 101.1 bps predicted by Harbor's model on CoinGecko's reserves; that is mostly the fee, and larger quotes
  on the same state show the model overstating impact on this concentrated pool (1% of the USDC side: 163 bps
  real, 202 modeled), so it sizes conservatively. A floor above the pool's output fails
  the slice; any other pool is refused. Nothing is signed on mainnet.
- **The burner on devnet** (`npm run devnet:burner`): [deployed immutable](https://explorer.solana.com/address/HkgMWJrWGePRBj5Jb4NJHSVDYErpMeinA6ubwsdYstNs?cluster=devnet), byte-for-byte the
  committed build, buying through a full-range DAMM v2 pool of test mints on devnet's DAMM v2 program, paid by a
  Squads spending limit: [one slice](https://explorer.solana.com/tx/21hnFU6M341yn2TfammqCgx3FNYUQA7BJgTVDAz6MU4aian196q8QpWGZZaaunwMFc7bq6fewsiwSV6R4amKMWsf?cluster=devnet) ($5, 29.46 tokens bought and burned, 103.5 bps over spot as
  modeled), and refusals onchain for [a floor the pool can't meet](https://explorer.solana.com/tx/4PAZpLpM6JErbg9mRCTNdJp4ZqJEmFbhbQm6SGWgDZeH1o7JeTYfVy31QAGs1mohppodc4nzj1ScAH2wY7j7uLt8?cluster=devnet), [another pool](https://explorer.solana.com/tx/2fF6m8ebobuxjQA9Z61y1BA7RtM2v7bLceMBBghZoNwTAUcC8fPvuei7N73NXE8d1P4aUJ4sm9TRpzkKYVG6Sh2G?cluster=devnet),
  [an overspend](https://explorer.solana.com/tx/21MyVnc2Ji8n7gkFCs5D7ZNPyPneNZdqg5kpFzYp6rWfFqfULxaGjZxXbZKd3Q4JVScMXUTkjGuKN9HkwchS2mdy?cluster=devnet) and [paying the executor](https://explorer.solana.com/tx/6ZYi2VFwKDpUFpzjwKqHQApEh1fL8UY9ihZ2NjEnHk7TTATw4zkVzoFPhZ3DjZpq8TaRC7deaBgXamAz8DXPB3T?cluster=devnet).

## Feedback on building with the CoinGecko API (optional)

- On the keyless tier, `/networks/solana/dexes/{dex}/pools` sorted by volume or transactions is almost
  entirely pools a day or two old. A `pool_created_before` filter on the free listing would make long-tail
  research (and dead-pool studies) possible without megafilter.
- `liquidity_events` is excellent for LP-pull detection. Mint and burn events for CPMM pools would let a
  desk reconstruct historical depth exactly instead of modelling it.
- The trades endpoint returns the last 300 trades. On a busy pool that's under an hour, so the concentration statistics
  over a fixed window need `trades/range` (Analyst).

## Demo video (≤ 3 minutes)

The script is in the README ("Three-minute demo script"). Shot list:

1. Dashboard, **Desk** tab: latest decision, rules grid, sizing chain, blast-radius card.
2. Terminal: `npm run mandate -- --token <PUMP> --budget 5000` (OK), then `--budget 440000` (not feasible).
3. **Onchain controls** tab: the seven steps, the `SpendingLimitExceeded` and `InvalidDestination` refusals,
   HALT after the kill switch, then the mainnet-fork card: the burner buying from the real DAMM v2 pool.
4. **Ledger** and **Watchlist** tabs: a refusal and its evidence hash, then `npm run verify` passing (offline),
   and `--market` (needs network: CoinGecko and the public Solana mainnet RPC) re-checking the stored candles (three timeframes, both ways) and trades.
5. **Backtest** tab: summary cards, the per-pool table including the rows Harbor loses, sensitivity, and
   the calibration table (model vs Jupiter).
