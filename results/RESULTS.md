# Harbor backtest results

Generated 2026-12-10T20:42:45.266Z from commit `bb6e303` · data tier: pro · window 2026-10-01 → 2026-12-01 · mandate `bd84a306`.
Plan: [prereg/PREREGISTRATION.md](../prereg/PREREGISTRATION.md) (committed before the first data fetch; the amendments below were each written before any strategy was simulated).
Data by CoinGecko API (onchain pool OHLCV, reserves).

## Headline

Harbor cheaper than TWAP in **14 of 20** pools (median -526.3 bps; significantly better 5, significantly worse 2); cheaper than one-shot in **16 of 20** (median -537.7 bps).

### Read this before the headline: most of the gap is a falling market

- The median pool moved -48.1% over the window, and 18 of 20 pools fell. Any strategy that spends later wins in a falling market.
- Harbor's caps make it spend later. The median share of the budget left to forced completion after the window: c0 (sizing only) 31.7%, c1 44.6%, Harbor (c2) 45.8%. In 8 pools Harbor spent most of its budget in forced completion, because the participation and impact caps kept nearly every slice under the minimum.
- Splitting Harbor − TWAP into the ablation steps (median across pools, bps): caps and deferral (c0 − TWAP) -37.2, premium rule (c1 − c0) 0.0, guards (c2 − c1) -0.1.
- Execution cost against each fill's own arrival price, which drift doesn't touch (median, bps): one-shot 74.8, TWAP 40.6, Harbor 53.0. Modeled impact + fee + fixed cost (median, bps): one-shot 74.8, TWAP 36.9, Harbor 36.7.
- **Exploratory, not preregistered:** with each pool's price trend removed, Harbor cheaper than TWAP in **5 of 20** pools (median 363.8 bps; significantly better 3, significantly worse 5); cheaper than one-shot in **6 of 20** (median 201.6 bps). Ablation steps there: caps and deferral 119.3, premium rule 0.0, guards 0.0. The caps left a median 49.4% of the budget to the preregistered forced completion, one day after the window. Modeled costs are close (Harbor 39.2 bps median, TWAP 37.0), so the gap is price, not impact: Harbor's in-window fills averaged -574.7 bps vs the window VWAP and its forced fills 470.6 bps (medians). The in-window figure is selected by the premium rule (it buys only below π_max over the 7-day VWAP), so it is not a strategy return on its own. A live desk does not force completion: unspent budget beyond the carry cap stays in the treasury.

What the preregistered numbers do support: Harbor kept its own participation and premium limits on every planned slice, and spent less in reverted spikes. What they don't support: that Harbor's rules buy several percent cheaper in general. Most of that came from waiting while prices fell.

- October (labelled in-sample; nothing was tuned): Harbor cheaper than TWAP in **17 of 20** pools (median -432.4 bps; significantly better 10, significantly worse 2); cheaper than one-shot in **18 of 20** (median -470.1 bps).
- November (out-of-sample): Harbor cheaper than TWAP in **12 of 20** pools (median -165.6 bps; significantly better 5, significantly worse 2); cheaper than one-shot in **15 of 20** (median -229.6 bps).
- Fixed $1k/day: Harbor cheaper than TWAP in **10 of 20** pools (median -145.1 bps; significantly better 3, significantly worse 7); cheaper than one-shot in **11 of 20** (median -158.0 bps).
- Fixed $10k/day: Harbor cheaper than TWAP in **8 of 20** pools (median 1274.0 bps; significantly better 2, significantly worse 10); cheaper than one-shot in **8 of 20** (median 357.3 bps).

Average share of spend in reverted spikes: one-shot 3.27%, TWAP 3.21%, Harbor 1.61%.
Slices above 5% of their slot's realized volume (Harbor's cap is on expected and trailing volume, which it can't see ahead): Harbor 16694, TWAP 77395, one-shot 23342.

Guards that ran in c2: PX, R3, R6. Not run: R1 (needs a liquidity-event history for the window; depth is reconstructed from candles instead); R2 (needs per-trade data for the window; candles carry no wallets); R4 (needs a historical route quote; not reconstructible); R0 (historical data is never stale); R5 (token authorities unchanged in window).

## Every pool

Price columns are the average price paid vs the window VWAP, in bps (lower is better). Differences are Harbor (c2) minus the other strategy, in bps of average price, with a day-block bootstrap 95% CI; negative means Harbor paid less.

| Pool | Band | B_d | One-shot | TWAP | Harbor | Harbor − TWAP | Harbor − one-shot | Spike spend Harbor / TWAP | Cheapest | Why |
|---|---|---|---|---|---|---|---|---|---|---|
| crypto / SOL | $50k-250k | $118 | -1358.7 | -1369.1 | -1600.1 | -267.6 [-956.1, 899.8] | -279.3 [-968.7, 886.9] | 0.4% / 0.8% | harbor | lower average price from timing (premium multiplier); difference vs TWAP not significant (CI crosses 0) |
| BUILD / SOL | $50k-250k | $44 | -743.3 | -743.8 | -2490.8 | -1887.4 [-2262.8, 1290.3] | -1887.8 [-2263.2, 1288.7] | 0.0% / 0.1% | harbor | the premium rule bought more below VWAP; difference vs TWAP not significant (CI crosses 0) |
| ALPHA / SOL | $50k-250k | $33 | -2680.6 | -2670.8 | -3123.5 | -617.6 [-1313.0, 631.6] | -605.1 [-1302.9, 645.5] | 2.8% / 9.9% | harbor | TWAP spent 9.9% in reverted spikes vs Harbor 2.8%; the premium rule bought more below VWAP; difference vs TWAP not significant (CI crosses 0) |
| CODEC / SOL | $50k-250k | $1482 | -2164.8 | -2261.0 | -2743.1 | -622.9 [-1982.7, 1381.1] | -738.0 [-2078.0, 1240.8] | 6.6% / 9.2% | harbor | one-shot paid 107 bps more in modeled impact; TWAP spent 9.2% in reverted spikes vs Harbor 6.6%; the premium rule bought more below VWAP; difference vs TWAP not significant (CI crosses 0) |
| GOLD / SOL | $50k-250k | $69 | -464.7 | -465.8 | -649.6 | -192.8 [-516.7, 6.0] | -194.0 [-519.6, 3.9] | 0.1% / 1.6% | harbor | TWAP spent 1.6% in reverted spikes vs Harbor 0.1%; the premium rule bought more below VWAP; difference vs TWAP not significant (CI crosses 0) |
| CRED / USDC | $250k-1M | $231 | 196.1 | 177.9 | -711.6 | -873.9 [-1132.1, 306.0] | -890.2 [-1146.5, 289.4] | 0.0% / 0.6% | harbor | TWAP spent 0.6% in reverted spikes vs Harbor 0.0%; the premium rule bought more below VWAP; difference vs TWAP not significant (CI crosses 0) |
| jobcoin / SOL | $250k-1M | $27 | -4231.3 | -4219.8 | -2533.0 | 2918.3 [-736.2, 5972.8] | 2943.9 [-717.5, 6009.7] | 0.4% / 2.6% | oneshot | 49% of the budget went to forced completion after the window; the premium rule deferred buying into a rising market; difference vs TWAP not significant (CI crosses 0) |
| PUMPCADE / SOL | $250k-1M | $820 | -654.6 | -686.7 | -637.5 | 52.8 [-334.0, 429.4] | 18.3 [-363.8, 392.5] | 2.7% / 9.2% | twap | 35% of the budget went to forced completion after the window; the premium rule deferred buying into a rising market; difference vs TWAP not significant (CI crosses 0) |
| CRUSH / SOL | $250k-1M | $10 | 990.9 | -618.0 | 1932.6 | 2718.5 [2189.3, 3370.9] | 856.8 [439.4, 1372.7] | 0.0% / 0.3% | twap | 100% of the budget went to forced completion after the window |
| TripleT / SOL | $250k-1M | $2522 | -3616.9 | -3725.6 | -3681.8 | 69.8 [-1037.7, 1160.4] | -101.6 [-1185.3, 979.3] | 7.7% / 7.6% | twap | 9% of the budget went to forced completion after the window; the premium rule deferred buying into a rising market; difference vs TWAP not significant (CI crosses 0) |
| CATE / SOL | $1M-5M | $24600 | -2978.2 | -3201.1 | -3660.9 | -676.4 [-1909.6, 430.4] | -972.4 [-2154.1, 99.9] | 6.5% / 7.6% | harbor | one-shot paid 289 bps more in modeled impact; TWAP spent 7.6% in reverted spikes vs Harbor 6.5%; the premium rule bought more below VWAP; difference vs TWAP not significant (CI crosses 0) |
| MET / USDC | $1M-5M | $2210 | -1467.2 | -1484.3 | -3344.5 | -2184.5 [-3266.4, 749.2] | -2200.2 [-3281.1, 724.7] | 0.2% / 2.5% | harbor | TWAP spent 2.5% in reverted spikes vs Harbor 0.2%; the premium rule bought more below VWAP; difference vs TWAP not significant (CI crosses 0) |
| neet / SOL | $1M-5M | $3558 | -580.8 | -629.9 | -943.5 | -334.7 [-679.6, -95.0] | -385.1 [-729.9, -145.7] | 2.0% / 6.6% | harbor | one-shot paid 52 bps more in modeled impact; TWAP spent 6.6% in reverted spikes vs Harbor 2.0%; the premium rule bought more below VWAP |
| TROLL / SOL | $1M-5M | $5597 | -487.5 | -542.3 | -526.1 | 17.1 [-263.3, 282.5] | -40.6 [-319.5, 222.6] | 2.5% / 3.8% | twap | deep pool: impact ≈ 0, so pacing adds little; 7% of the budget went to forced completion after the window; the premium rule deferred buying into a rising market; difference vs TWAP not significant (CI crosses 0) |
| PUMP / USDC | $5M+ | $37720 | -1522.9 | -1554.3 | -1921.6 | -434.9 [-939.7, 2.3] | -470.3 [-973.2, -35.4] | 0.2% / 1.9% | harbor | one-shot paid 33 bps more in modeled impact; TWAP spent 1.9% in reverted spikes vs Harbor 0.2%; the premium rule bought more below VWAP; difference vs TWAP not significant (CI crosses 0) |
| DOGEFATHER / SOL (collapsed) | collapsed (<$50k today) | $10 | -445.0 | -433.7 | -3675.8 | -3389.1 [-3741.8, -2990.2] | -3381.3 [-3734.6, -2981.6] | 0.0% / 0.0% | harbor | lower average price from timing (premium multiplier) |
| GTA6 / SOL (collapsed) | collapsed (<$50k today) | $10 | 10213.0 | 570.2 | 41188.7 | 38427.2 [35527.9, 41848.8] | 15324.6 [14186.6, 16657.2] | 0.0% / 0.1% | twap | 100% of the budget went to forced completion after the window |
| FISTFLOOR / USDC (collapsed) | collapsed (<$50k today) | $10 | -172.5 | -216.6 | -1765.1 | -1582.8 [-1923.7, -1192.2] | -1620.5 [-1958.3, -1234.2] | 0.0% / 0.0% | harbor | one-shot paid 30 bps more in modeled impact |
| TODE / SOL (collapsed) | collapsed (<$50k today) | $10 | -1717.3 | -1704.6 | -3838.2 | -2572.0 [-2952.4, -2131.5] | -2560.6 [-2940.7, -2119.9] | 0.0% / 0.0% | harbor | lower average price from timing (premium multiplier) |
| ONBOARD / SOL (collapsed) | collapsed (<$50k today) | $10 | -98.3 | -87.6 | -2795.5 | -2731.9 [-3198.0, -2170.8] | -2724.0 [-3190.9, -2162.8] | 0.0% / 0.0% | harbor | lower average price from timing (premium multiplier) |

No pool was dropped.

## Deviations from the plan

- Amendment 2: the keyless dex listings held almost no pool old enough for a warm-up; base tokens from the network listing and their pools were added as candidates.
- Amendment 3: B_d floor of $10/day; drop rule as written (no warm-up data only); empty days count as zero volume; depth inputs from one moment; small budgets fire minimum slices.
- Amendment 4: with the Analyst key, live established pools from megafilter were added, and a drawn pool must have traded on at least 14 of the 28 warm-up days (17 draws skipped, all listed in prereg/universe.json).
- Skip efficacy compares mid prices (the later fills' fee and impact would have been paid at the skip too); fixed before any run, after review.
- Price series are extended flat after a pool's last trade so every strategy spends its whole budget; fixed before any run, after review.

## Ablation and skip efficacy

Skip efficacy compares the mid price at each skip with the USD-weighted mid of Harbor's fills over the next 24 hours.

| Pool | c0 sizing only | c1 + premium | c2 + guards | Skips | Saved / cost | $-weighted saving (bps) |
|---|---|---|---|---|---|---|
| crypto / SOL | -1615.9 | -1598.5 | -1600.1 | 209 | 205/4 | 452.1 |
| BUILD / SOL | -2439.0 | -2490.8 | -2490.8 | 59 | 10/0 | 299.9 |
| ALPHA / SOL | -2731.5 | -3094.7 | -3123.5 | 888 | 304/50 | 801.6 |
| CODEC / SOL | -2369.4 | -2694.8 | -2743.1 | 1107 | 715/51 | 962.2 |
| GOLD / SOL | -452.1 | -646.2 | -649.6 | 553 | 443/17 | 432.7 |
| CRED / USDC | -559.6 | -711.6 | -711.6 | 487 | 218/0 | 410.1 |
| jobcoin / SOL | -3531.4 | -2569.7 | -2533.0 | 1625 | 520/54 | 261.2 |
| PUMPCADE / SOL | -638.1 | -636.3 | -637.5 | 2354 | 1308/97 | 804.1 |
| CRUSH / SOL | 1932.6 | 1932.6 | 1932.6 | 7 | 0/0 | 0.0 |
| TripleT / SOL | -3690.9 | -3681.8 | -3681.8 | 786 | 536/134 | 520.9 |
| CATE / SOL | -3162.7 | -3660.0 | -3660.9 | 685 | 432/33 | 681.1 |
| MET / USDC | -3153.9 | -3340.9 | -3344.5 | 267 | 203/8 | 609.7 |
| neet / SOL | -643.5 | -942.3 | -943.5 | 820 | 726/25 | 714.1 |
| TROLL / SOL | -553.2 | -526.0 | -526.1 | 639 | 342/111 | 300.0 |
| PUMP / USDC | -1557.9 | -1916.7 | -1921.6 | 1058 | 651/69 | 405.7 |
| DOGEFATHER / SOL | -3675.8 | -3675.8 | -3675.8 | 1 | 0/0 | 0.0 |
| GTA6 / SOL | 41188.7 | 41188.7 | 41188.7 | 99 | 7/1 | 528.1 |
| FISTFLOOR / USDC | -1765.1 | -1765.1 | -1765.1 | 18 | 0/0 | 0.0 |
| TODE / SOL | -3838.2 | -3838.2 | -3838.2 | 0 | 0/0 | 0.0 |
| ONBOARD / SOL | -2795.5 | -2795.5 | -2795.5 | 1 | 0/0 | 0.0 |

## Sensitivity (median Harbor − TWAP, bps; pools where Harbor is cheaper)

| Parameter | Value | Median vs TWAP | Ahead of TWAP | Median vs one-shot |
|---|---|---|---|---|
| depth × | 0.5 | -510.1 | 14 | -553.5 |
| depth × | 1 | -526.3 | 14 | -537.7 |
| depth × | 2 | -527.3 | 14 | -590.5 |
| τ | 0 | -634.5 | 15 | -840.1 |
| τ | 300 | -634.0 | 15 | -839.2 |
| τ | 1800 | -526.3 | 14 | -537.7 |
| τ | permanent | -136.2 | 12 | -2168.8 |
| π_max | 0.02 | -677.1 | 15 | -727.9 |
| π_max | 0.04 | -526.3 | 14 | -537.7 |
| π_max | 0.08 | -357.4 | 16 | -450.0 |

## Assumptions and limits

- Fill: open of the 5-min candle containing the decision time + CPMM premium on reconstructed depth + own transient impact (τ = 30 min).
- Depth: constant-L from today's reserves: y_t = y_now · sqrt(P_t/P_now); collapsed pools floored at k × ADTV_28d(t) (k = 3.88).
- Fee 30 bps; fixed cost $0.0006/slice; decision data lag 60 s.
- SOL-quoted depth ignores SOL/USD moves; no arbitrage refill between slices; no feedback from other traders; price path is single and historical.
- By construction (and tested), Harbor never planned a slice above 5% of the smaller of expected and trailing slot volume, above its impact cap, or at a premium of π_max or more over the 7-day VWAP.
