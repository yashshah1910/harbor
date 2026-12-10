# Harbor backtest: pre-registration

This file, `prereg/plan.json` and `src/backtest/universe.ts` are committed **before** the universe is
selected and before any backtest result exists. The git commit time is the timestamp. Anything that
changes after results are seen is listed under "Deviations" at the end of `RESULTS.md`, with the reason.

## Question

For the same USDC budget on the same historical price path, does Harbor's policy buy more tokens per
dollar, pay closer to VWAP and avoid more reverted spikes than a naive one-shot or a naive TWAP?
Where it does not, why not?

Hypotheses (expectations, not claims):

1. In thin pools Harbor beats one-shot by a wide margin (impact) and beats TWAP modestly (spikes).
2. In deep pools TWAP, Harbor and one-shot are close.
3. The ablation shows which rules earn their keep. A rule that costs money out of sample is reported as such.

## Window and split

- Window: 2026-10-01 00:00 UTC to 2026-12-01 00:00 UTC (61 days).
- October is labelled in-sample and November out-of-sample. **No parameter was tuned on either month.**
  All parameters are the mandate defaults in `src/core/mandate.ts` at this commit, frozen in `plan.json`.
- Warm-up: the 28 days before the window (ADTV, 14-day intraday profile, 7-day VWAP).
- Forced completion: budget a strategy has not spent by the window end is spent by TWAP over the day
  after the window. Every strategy spends the same total.

## Universe

Pools on Solana PumpSwap and Meteora DAMM v2 (both constant-product, so the impact model is exact).

**Keyless selection (the run anyone can repeat):** candidates are the union of GeckoTerminal/CoinGecko
onchain listings `/networks/solana/dexes/{pumpswap,meteora-damm-v2}/pools` with
`sort ∈ {h24_volume_usd_desc, h24_tx_count_desc}`, pages 1–10, fetched once at selection time.

Eligible: created before 2026-09-03 00:00 UTC (so the warm-up exists); quote token is SOL or USDC;
base token is not SOL, USDC or USDT.

Bands by today's `reserve_in_usd`, filled in ascending order of `sha256(seed + ":" + pool_address)`:

| Band | Pools |
|---|---|
| $50k–250k | 5 |
| $250k–1M | 5 |
| $1M–5M | 5 |
| $5M+ | 3 (PUMP/USDC `2uF4Xh61rDwxnG9woyxsVQP7zuA6kLFpb3NvnRQeoiSd` always included) |
| collapsed: reserve today < $50k | up to 5 |

"Collapsed" pools stand in for dead pools: they traded before the window and their liquidity is gone
today. A keyless listing only shows pools that still trade, so pools that stopped trading entirely
cannot be found without CoinGecko's `megafilter` (Analyst plan). **With an Analyst key** the same
script adds up to 5 pools from `/onchain/pools/megafilter` (same dexes, created before 2026-09-03,
`reserve_in_usd_max=50000`, sorted by `h24_volume_usd_asc`), in the same hash order.

A selected pool is dropped only if CoinGecko returns no candles before the window start (no warm-up).
Dropped pools are listed in the results with that reason. Nothing else is dropped.

Seed: `harbor-2026-12-11`.

### Amendment 2 (11 Dec 2026, after the first selection, before any backtest candle was fetched)

The first keyless selection (`prereg/universe-v1.json`, kept unchanged) found **3 eligible pools in 800
listing rows**. The dex listings are sorted by today's volume and transaction count, and nearly every row
is a pool created in the last day or two, so almost none has the 28-day warm-up. No backtest data had been
fetched and no result had been computed.

Added source, same eligibility rule, same bands, same seed and hash order:

1. The network-wide listing `/networks/solana/pools`, `sort ∈ {h24_volume_usd_desc, h24_tx_count_desc}`,
   pages 1–10. Its rows on PumpSwap or DAMM v2 are candidates too.
2. Its base tokens (excluding SOL, USDC, USDT), ordered by `sha256(seed + ":" + mint)`, first 150.
3. For each, `/networks/solana/tokens/{mint}/pools` (first page). Rows on PumpSwap or DAMM v2 are candidates.

This reaches established tokens' PumpSwap and DAMM v2 pools, including ones whose liquidity has since
collapsed, which today's volume-sorted listings never show. The dex-listing rows from the first selection
are reused as fetched (their hash is in `universe-v1.json`). The result is `prereg/universe.json`.
The remaining bias, stated with the results: every candidate is reached through a token that some pool
still trades actively today.

## Strategies

Identical total USDC per pool.

- **(a) One-shot daily:** the day's budget in one swap at hour H, run for every H in 0–23 and averaged.
- **(b) TWAP:** B_d / 96 every 15 minutes, no skips, fixed fees on every slice.
- **(c0) Harbor sizing only:** participation, impact and catch-up caps; no premium multiplier, no guards.
- **(c1)** c0 + premium (the schedule multiplier m(π) and the PX cap at π_max = 4%).
- **(c2)** c1 + every guard the data supports: R3 (spike/unstable arrival) and R6 always; R1 (LP pull,
  from `liquidity_events`) and R2 (wash, from `trades/range`) only when an Analyst key supplies the data.
  The results say which guards ran.

Harbor variants run the same `decide()` function as the live desk.

## Budget

`B_d` = 0.5% of the pool's median daily USD volume over the 28 days before the window (no look-ahead).
Also reported: fixed budgets of $1k/day and $10k/day for every pool.

## Fill model

- Decision at slot start t uses only candles closed by t − 60 s.
- Fill at the open of the 5-minute candle containing t, plus the CPMM premium for the slice on depth
  reconstructed as `y_t = y_now · sqrt(P_t / P_now)` (constant-L), plus the strategy's own transient
  impact decaying with τ = 30 min.
- Collapsed pools: today's reserve says nothing about their depth during the window, so their depth is
  `max(constant-L estimate, ADTV_28d(t) × k)`, where k is the median of `y_now / ADTV_28d(now)` over the
  non-collapsed pools in the universe (a turnover model). With an Analyst key, depth comes instead from
  `liquidity_events` (L walked back from today). Added before any data was fetched.
- Fee: 30 bps. Fixed cost per slice: $0.0006 (10,000 lamports); token-account rent $0.12 once.
- Limits stated with results: SOL-quoted depth ignores SOL/USD moves within the window; no arbitrage
  refill between slices; no feedback from other traders reacting to the buys.

## Metrics

Tokens per $1,000; average price vs window VWAP (bps); modeled cost (impact + fee + fixed, bps);
implementation shortfall vs arrival (mean and p95); share of spend in reverted spikes (P ≥ 1.05 ×
VWAP_24h and the next-24h low ≤ 0.95 P) and its excess cost; slot participation (max, p95, slices over 5%);
skip efficacy for c2 (share of skips that saved money vs the next 24 h of buying, $-weighted saving,
and the skips that cost money).

## Statistics and reporting

- Per pool: Harbor (c2) minus TWAP and minus one-shot, in bps of average price, with a 1,000-draw
  day-block bootstrap 95% CI (seed 20261211).
- Across pools: the median difference and a sign count ("Harbor ahead in N of M").
- **Every pool is shown, including the ones where TWAP or one-shot wins**, each with a machine-generated reason.
- Sensitivity: depth × {0.5, 1, 2}; τ ∈ {0, 5 min, 30 min, permanent}; π_max ∈ {2%, 4%, 8%}.
- Claims are limited to: "Harbor never exceeded ρ or π_max" (by construction, checked by test), and
  "on this sample, Harbor's average price vs VWAP was X with CI [a, b]". No claim that buybacks move prices.

## Amendment 3 (11 Dec 2026, before any backtest result was computed)

Written after an independent review of the backtest code, while the candle data was still being fetched.
Nothing below was chosen by looking at results; there were none.

1. **Budget floor.** `B_d = max($10, 0.5% × pre-window median daily volume)`. The plan gave only the 0.5%
   rule; a pool whose median day traded under $2,000 would otherwise get a budget below one $1 minimum slice
   a day, and every strategy would just be forced completion. The fixed $1k and $10k/day runs are unaffected.
2. **Drop rule, as written above:** a pool is dropped only if it has no candles before the window start
   (the first implementation also dropped pools with under 7 days of warm-up; that was a bug).
3. **Days with no candles count as zero volume** in ADTV and in the pre-window median (candles are fetched
   with empty intervals, so a day without trades is a real zero, not missing data).
4. **Depth reconstruction uses one moment for both inputs:** `P_now` is the snapshot's price, read with
   `y_now`, not the last candle of the window. The collapsed-pool turnover `k` is `y / ADTV_28d` with both
   taken at the window end (y there from the same constant-L model).
5. **Small budgets fire minimum slices:** the live sizing rule changed so that once the amount owed reaches
   `s_min`, the desk buys `s_min` (before, a small budget could never clear the catch-up cap). The backtest
   uses the same `decide()` and so the same rule.

## Amendment 4 (11 Dec 2026, before any backtest result was computed)

Written after the first selection run with an Analyst key and before any strategy was simulated. That run
produced 7 pools: the $250k–$1M and $1M–5M bands were empty, and the collapsed draws were pools that had
already stopped trading before the warm-up (one had no candle at all), so they would test nothing.

1. **Live established pools from megafilter.** With an Analyst key, `/pools/megafilter` is also queried for
   pools on the two dexes created before the cutoff with `reserve_in_usd_min = 50000`, sorted by 24h volume,
   5 pages per dex. These rows join the candidates under the same eligibility rule, bands, seed and order.
2. **A pool must be a live market at the window start.** Each band is walked in its hash order. A drawn pool
   that traded on fewer than 14 of the 28 warm-up days is skipped and the next pool in the order replaces it,
   up to 40 draws per band. This is the question a treasury actually faces: its pool is alive today; does
   Harbor protect it if the pool dies over the next two months? Forced pools (PUMP) are always kept.
3. **Every draw is published.** `prereg/universe.json` lists each draw with its active warm-up days and
   whether it was selected or skipped, so the replacement can be audited. The selection uses only data from
   before the window start; it does not look at any outcome inside the window.

The first selection's output was not committed and no simulation was run on it.

*Note added after review (11 Dec 2026):* the first selection attempt had already fetched 5-minute candles for
six pools (three of which amendment 4 later selected) before amendment 4 was committed. No strategy had been
simulated on them, and the replacement rule uses only the 28 days before the window.
