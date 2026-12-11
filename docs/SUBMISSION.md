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
  participation in clean volume (wash removed), by impact computed from the pool's reserves, and by the day's
  budget;
- **refuses** when liquidity was just pulled (`liquidity_events` with the Analyst key, reserve history
  without), when volume looks washed (round-trips, one dominant buyer, few effective traders, volume without
  people), into price spikes, when the token's mint or freeze authority changes, or when the data is stale.
  These refusals are a risk control, not a price edge: the backtest can't replay the LP-pull and wash checks,
  and the ones it can replay add about nothing to the average price;
- **records the evidence**: the raw responses each decision was made from are hashed into its onchain memo, so
  `npm run verify` can re-derive every decision, including the refusals.

The same data drives a preregistered backtest on 20 PumpSwap and Meteora DAMM v2 pools, collapsed ones
included. Its headline (Harbor cheaper than TWAP in 14 of 20) is mostly a falling market, and six thin pools
never let Harbor buy at all; the results say both. It finds no timing skill either: a same-dollars comparison
that looked favourable wins just as much on randomized price paths, and we publish that null next to it. At
$10k/day the caps cost money, which is what the pre-trade check is for. With each pool's trend removed, Harbor is
cheaper than TWAP in only 4 of 14 tested pools (median +152 bps). What the backtest supports is narrow: the
premium rule halves the spend in reverted spikes, by design and at about 57 bps on detrended paths. The case
for the other guards is the refusals the live desk records. The same data also drives a pre-trade check (`npm run mandate`) that tells a treasury whether its budget can be spent in
its pool at all.

## How does your project use Solana?

- **Squads v4.** The budget sits in a multisig vault. A spending limit, added by a config transaction both
  members approve, lets one executor key move at most H USDC per day, and only to the venue. The memo of
  that config transaction carries the mandate's hash.
- **One atomic transaction per slice:** `spendingLimitUse` → swap → `burnChecked` of everything bought → memo
  with the evidence hash. If any step fails, nothing moves.
- **Memos for refusals,** and hourly Merkle roots of all decisions.
- **Run on Solana devnet**, against the Squads v4 program deployed there
  ([spending limit](https://explorer.solana.com/address/23frLWyHrXv6UA3b4eJeaMh1kM59s6UAsxxHkn9tC1Mx?cluster=devnet); all transactions in
  [`web/data/controls-devnet.json`](../web/data/controls-devnet.json)):
  - [one atomic slice](https://explorer.solana.com/tx/65heCib4Ra5SSriubDQ5Fs1W8qwai6rjjhio6ajzGS3GgC1UJgB1RE7wV2DZmh9TwDsVnWtTWSoeDkub74ecHgur?cluster=devnet): $3 through the limit, tokens bought and burned, memo;
  - [overspend](https://explorer.solana.com/tx/17SCvaLvxDcndLB4UXPWaG9cojMGGfjE14JwHEEWyzHukzbS92hzqNrPDHZqeESVXQhKZK15khp1yN8HTpncfaG?cluster=devnet) → `SpendingLimitExceeded`, a failed transaction kept onchain;
  - [paying the executor itself](https://explorer.solana.com/tx/4ypLxtJNCZHxsQWkGuLPRzzLi1UJhc2pxKMjcSg1J6VNu7siTbqoRigoyjVrsBjE11r39nD6KTfiXZZFZUy6WumZ?cluster=devnet) → `InvalidDestination`;
  - [`RemoveSpendingLimit`](https://explorer.solana.com/tx/5LmeWfMQpyupB7JfnURY8ZfoknZJSvogQzYGjBM5EqijEnf13w626jv6vtR438kERBVT1obAaEa1VrGVJje5b8LC?cluster=devnet) → the desk decides `HALT`, and
    [a spend afterwards](https://explorer.solana.com/tx/5A2BLmcPgFxdLSC9QyaXiYboZ2ETfoivYJeT5Bpp14RgpGsCDQcATLZe7EYffTXD22rA9WA6MnaWLQeq7rXUF919?cluster=devnet) fails.
- **And against the mainnet Squads v4 build** (pinned sha256) in LiteSVM, keyless, in the test suite. Devnet runs a
  different build, so the controls are shown on both. All tokens are test tokens; nothing touches mainnet.

## Feedback on building with the CoinGecko API (optional)

- On the keyless tier, `/networks/solana/dexes/{dex}/pools` sorted by volume or transactions is almost
  entirely pools a day or two old. A `pool_created_before` filter on the free listing would make long-tail
  research (and dead-pool studies) possible without megafilter.
- `liquidity_events` is excellent for LP-pull detection. Mint and burn events for CPMM pools would let a
  desk reconstruct historical depth exactly instead of modelling it.
- The trades endpoint returns the last 300 trades. On a busy pool that's under an hour, so wash statistics
  over a fixed window need `trades/range` (Analyst).

## Demo video (≤ 3 minutes)

The script is in the README ("Three-minute demo script"). Shot list:

1. Dashboard, **Desk** tab: latest decision, rules grid, sizing chain, blast-radius card.
2. Terminal: `npm run mandate -- --token <PUMP> --budget 5000` (OK), then `--budget 440000` (not feasible).
3. **Onchain controls** tab: the six steps, the `SpendingLimitExceeded` and `InvalidDestination` refusals,
   HALT after the kill switch.
4. **Ledger** and **Watchlist** tabs: a refusal and its evidence hash, then `npm run verify` passing.
5. **Backtest** tab: summary cards, the per-pool table including the rows Harbor loses, sensitivity, and
   the calibration table (model vs Jupiter).
