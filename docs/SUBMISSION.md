# Submission answers (Trading & Financial Markets track)

Answers for the submission form. Backtest numbers come from [`results/RESULTS.md`](../results/RESULTS.md); devnet
links come from the reports in [`web/data`](../web/data).

## Project name and one-line pitch

**Harbor**: a buyback desk for Solana project treasuries that buys on fixed rules, burns what it buys, and leaves
an onchain receipt for every buy and every refusal. CoinGecko data sizes and vetoes each slice; a Squads spending
limit caps every dollar, and can pay only a program that burns.

## Who is it for?

The treasury or ops lead at a small-to-mid Solana project that has publicly committed to buy back its token.
Today they click "swap" from the multisig once a day, hand USDC to an opaque market maker, or run an ad-hoc bot
with a hot key and no cap. Harbor gives them a cap the bot can't exceed, rules that decide when and how much, and
a record anyone can re-check.

## What role does the CoinGecko API play?

CoinGecko data makes every decision. Each 15-minute slot the desk reads the pool, 1-minute, 15-minute and hourly
OHLCV, recent trades and token info from the CoinGecko onchain API (and `liquidity_events` with the Analyst key).
From those it:

- **sizes the slice**: a volume-profile schedule tilted by the premium over the 7-day VWAP, capped by
  participation in volume with round trips removed, by impact from the pool's reserves, and by the day's budget;
- **refuses** when liquidity was just pulled, when volume is concentrated in a few wallets (round trips, one
  dominant buyer, few effective traders, volume without new traders), into price spikes, when the token's mint or
  freeze authority changes, or when the data is stale. These are risk controls, not a price edge;
- **records the evidence**: each decision's raw responses are hashed into its onchain memo, so `npm run verify`
  re-derives every decision, refusals included, and `verify --market` re-fetches the inputs from CoinGecko to
  show they weren't edited (29,907 candles equal on the checked-in PUMP run).

The same data drives a pre-trade check (`npm run mandate`: can this budget be spent in this pool at all?) and a
preregistered backtest.

## How does your project use Solana?

- **Squads v4.** The budget sits in a multisig vault. A spending limit, added by a config transaction both members
  approve, lets one executor key move at most H USDC per Squads period (2 × H around a reset), and only to Harbor's
  program. The config transaction's memo carries the mandate's hash.
- **Two Anchor programs of our own, both deployed immutable on devnet.**
  - The **burner** ([`programs/harbor-burner`](../programs/harbor-burner)) is the mainnet destination: it swaps
    the USDC it receives through one pinned Meteora DAMM v2 pool by CPI, requires `min_out`, and burns everything it
    bought. On devnet it is [deployed immutable](https://explorer.solana.com/address/HkgMWJrWGePRBj5Jb4NJHSVDYErpMeinA6ubwsdYstNs?cluster=devnet),
    byte-for-byte the committed build, buying through a DAMM v2 pool of test mints on devnet's DAMM v2 program:
    [one slice](https://explorer.solana.com/tx/21hnFU6M341yn2TfammqCgx3FNYUQA7BJgTVDAz6MU4aian196q8QpWGZZaaunwMFc7bq6fewsiwSV6R4amKMWsf?cluster=devnet)
    ($5, 29.46 tokens bought and burned, 103.5 bps over spot as modeled), and refusals onchain for
    [a floor the pool can't meet](https://explorer.solana.com/tx/4PAZpLpM6JErbg9mRCTNdJp4ZqJEmFbhbQm6SGWgDZeH1o7JeTYfVy31QAGs1mohppodc4nzj1ScAH2wY7j7uLt8?cluster=devnet),
    [another pool](https://explorer.solana.com/tx/2fF6m8ebobuxjQA9Z61y1BA7RtM2v7bLceMBBghZoNwTAUcC8fPvuei7N73NXE8d1P4aUJ4sm9TRpzkKYVG6Sh2G?cluster=devnet),
    [an overspend](https://explorer.solana.com/tx/21MyVnc2Ji8n7gkFCs5D7ZNPyPneNZdqg5kpFzYp6rWfFqfULxaGjZxXbZKd3Q4JVScMXUTkjGuKN9HkwchS2mdy?cluster=devnet)
    and [paying the executor](https://explorer.solana.com/tx/6ZYi2VFwKDpUFpzjwKqHQApEh1fL8UY9ihZ2NjEnHk7TTATw4zkVzoFPhZ3DjZpq8TaRC7deaBgXamAz8DXPB3T?cluster=devnet).
  - On a **mainnet fork** (`npm run fork`: DAMM v2's real program bytes and the real MET/USDC pool's accounts in
    LiteSVM), the same slice bought 29.45 MET from the real pool and burned it, 101.0 bps over spot against 101.1
    predicted from CoinGecko's reserves. Larger quotes on the same state show the model overstating impact on this
    concentrated pool (1% of the USDC side: 163 bps real, 202 modeled), so it sizes conservatively. Nothing is
    signed on mainnet.
  - The **venue** ([`programs/harbor-venue`](../programs/harbor-venue),
    [immutable on devnet](https://explorer.solana.com/address/2LMJr8o1emaPfXJXXPRAAJ4bNre79MHThFrUaZ5jySff?cluster=devnet))
    is a constant-product pool with no withdraw and no admin, used where test tokens have no market.
- **One atomic transaction per slice, signed by the executor alone:** `spendingLimitUse` → swap and burn with a
  slippage floor set from the market → memo with the evidence hash. If any step fails, nothing moves.
- **A live desk on devnet, settling through the burner**
  ([`examples/desk-devnet-burner`](../examples/desk-devnet-burner)): 11 decisions on PUMP's live CoinGecko data.
  4 buys, each one transaction in which the [spending limit](https://explorer.solana.com/address/2HEJzXiWWph2ny1hnZyZUvUvmwuJv2qwfSAEyLhkaEo4?cluster=devnet)
  paid the burner, which bought test tokens from a DAMM v2 pool on devnet and burned them all
  ([one](https://explorer.solana.com/tx/3LS1cyUsPKkcgRyD59ncZXbPQPErXmHJdvsXpU4qhJnzJDDZhdDDxbW8uJTJyhPy4YshmXAxVLGVHE3oxVQU6Qip?cluster=devnet)).
  3 slices were refused by the onchain floor when PUMP fell 1–3% and the test pool, which has no arbitrageurs,
  didn't follow ([one](https://explorer.solana.com/tx/4uS3Yr32AxkcdettjaV1E8dr3zSrxCMnkAVi8TapVoua7AfM1Vkhfxfk5SRBLPmXrHcWkAKbiV7RjR7NUiUZNtgZ?cluster=devnet)),
  and 4 by the rules (stale data, one wallet at 37% and 48% of buys). `npm run verify -- --state examples/desk-devnet-burner --onchain`
  re-reads the limit, 11/11 memos, 4/4 [hourly Merkle roots](https://explorer.solana.com/tx/E5j4FvVbAGytwUbTzaJgFkq3rqJvVGEJ6pfdmdT42AuoEMJ2GJ9jRTVADTFK33hQVC1noF8ykQHxgVSyR3HaZmm?cluster=devnet)
  and each buy and burn to the atomic unit. The example stops at 15:00 UTC: the machine running the desk then
  slept, and the next root landed later than `verify` accepts (the README says what came after).
- **Two earlier devnet runs settled on the venue.** [`examples/desk-devnet`](../examples/desk-devnet): 6 buys and
  5 refusals ([one wallet was 47.3% of buys](https://explorer.solana.com/tx/3BXbJQoCSN1vTWhfperRH88LDXZ8jsoxTj6tsXiU1MfV3vq8ApX9RQb67dpE25pKCxFMFcWpjwDZH3HdqRmCUT5C?cluster=devnet)).
  [`examples/desk-devnet-codec`](../examples/desk-devnet-codec), on a thinner pool, never bought: it waited,
  refused routes 54–72 bps worse than CoinGecko's model, and one BUY was stopped by the market floor before it was sent.
- **The controls on devnet** ([all transactions](../web/data/controls-devnet.json)):
  [overspend](https://explorer.solana.com/tx/5VMq55db7nCbXcrdHL8sY2JXLJhcPsCnZi3cnzgtqsoynZuM77srh96PRg6Sz1uNZSe1ynJfdscDZj5k7kdatGCg?cluster=devnet) → `SpendingLimitExceeded`;
  [paying the executor](https://explorer.solana.com/tx/1wYt1mB9fWKZnHRc8dKaKk1FN96kJzJdLaWFmDXyC8BNfobyXUFoGT46cfucDSNof7E56mkJBFgx2WDiWR5eydq?cluster=devnet) → `InvalidDestination`;
  [taking the venue's USDC](https://explorer.solana.com/tx/4iAh3jfFg1xhBJoT5JDVPvPfRDbeCxmAfe6KUDaJ63y2BetRhJGxCezJ1B4KB58TeTHAfQm3uDi5QxqzkKmDB4fk?cluster=devnet) → refused by the token program;
  [`RemoveSpendingLimit`](https://explorer.solana.com/tx/2ZiNk8Mbnm2Rbav4rxypTq1mG7Crfm41Da6WfaGSEBcduEiLmB6U9oUccq5agnzDcMmXhib6o3rt1SvAckn7YdQf?cluster=devnet) → the desk decides `HALT`.
  The same controls run in the test suite against the mainnet Squads v4 build (pinned sha256) in LiteSVM.

## Results: are the numbers right?

A preregistered backtest on 20 PumpSwap and Meteora DAMM v2 pools, five of them since collapsed. The headline
(Harbor cheaper than TWAP in 14 of 20) is mostly a falling market, and six thin pools never let Harbor buy at all;
the results say both. There is no timing skill: a same-dollars comparison that looked favourable wins just as much
on randomized price paths, and we publish that null next to it. With each pool's trend removed, Harbor is cheaper
than TWAP in only 4 of 14 tested pools, which we read as inconclusive. What holds is narrow: the premium rule halves
the spend in reverted price spikes, at about 57 bps. At $10k/day the caps cost money, which is what the pre-trade
check is for. **Harbor's case is risk control and an audit trail, not a price edge.** The deviations from the plan
and the known limits are listed in [`results/RESULTS.md`](../results/RESULTS.md) and the README.

## Links

- Code: this repository. Quickstart (no keys or wallet): `npm install && npm test`, then `npm run verify -- --state examples/desk-devnet-burner`, `npm run devnet:controls`, `npm run fork`, `npm run web`.
- Dashboard: `npm run web` (http://localhost:4173), from the checked-in runs.
- Demo video: _link to add_. Script: [`docs/DEMO.md`](DEMO.md).

## What's next

- Deploy the burner on mainnet for a treasury that wants it, with an allowlist of a few pools so each slice can
  take the cheapest (Squads allows several destinations; one pinned pool cost 56–60 bps more than Jupiter's best
  route on PUMP).
- Put the floor onchain: `min_out` from an oracle or a TWAP the program reads, so a stolen executor key can't set
  a low floor and sandwich its own buys.
- Trader baselines from hourly unique traders rather than 24h ÷ 24, as a new rule version.

## Feedback on building with the CoinGecko API (optional)

- On the keyless tier, `/networks/solana/dexes/{dex}/pools` sorted by volume or transactions is almost entirely
  pools a day or two old. A `pool_created_before` filter on the free listing would make long-tail research (and
  dead-pool studies) possible without megafilter.
- `liquidity_events` is excellent for LP-pull detection. Mint and burn events for CPMM pools would let a desk
  reconstruct historical depth exactly instead of modelling it.
- The trades endpoint returns the last 300 trades. On a busy pool that's under an hour, so concentration statistics
  over a fixed window need `trades/range` (Analyst).
- The pool endpoint carries no update time, so a freshness check can only age the newest candle.
