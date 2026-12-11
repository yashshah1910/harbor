# Harbor backtest results

Generated 2026-12-10T23:26:33.336Z from commit `94c0178` · data tier: pro · window 2026-10-01 → 2026-12-01 · mandate `bd84a306`.
Plan: [prereg/PREREGISTRATION.md](../prereg/PREREGISTRATION.md) (committed after the window closed but before this repo fetched its data; the amendments below were each written before any strategy was simulated).
Data by CoinGecko API (onchain pool OHLCV, reserves).

## Headline

Harbor cheaper than TWAP in **14 of 20** pools (median -526.3 bps; significantly better 1, significantly worse 0); cheaper than one-shot in **16 of 20** (median -537.7 bps).

### Read this before the headline

**Six of the 20 pools never tested Harbor.** CRUSH / SOL, DOGEFATHER / SOL, GTA6 / SOL, FISTFLOOR / USDC, TODE / SOL, ONBOARD / SOL had a pre-window median daily volume of at most $111. Their budget sat at the $10 floor, Harbor's caps never let a slice through, and 100% of it was bought in the day after the window. Their rows are kept (as preregistered) but they say nothing about Harbor's rules. Their CIs are marked "not estimable" when Harbor's spend sits on one day.

**On the 14 pools where Harbor bought in the window:** Harbor cheaper than TWAP in **10 of 14** pools (median -384.8 bps; significantly better 1, significantly worse 0); cheaper than one-shot in **12 of 14** (median -427.7 bps). Harbor spent a median 69% of its budget inside the window.

**But the market fell.** The median pool moved -48.1% over the window and 18 of 20 fell, so spending later wins. Splitting Harbor − TWAP on the tested pools (each strategy's average price vs the window VWAP, in bps, differenced; means add up, medians shown in brackets):

| Step | Mean | Median |
|---|---|---|
| Caps and deferral (c0 − TWAP) | -265.9 | -12.3 |
| Premium rule (c1 − c0) | -100.8 | -169.5 |
| Guards R3, R6 (c2 − c1) | -4.1 | -1.2 |
| Total (c2 − TWAP) | -370.8 | -340.5 |

Means and medians disagree: by the mean, caps and deferral carry most of the gap; by the median, the premium rule does. The premium rule spends less when the price is above its 7-day VWAP, so in a falling market it also defers, and its step is largely drift too. The guards (R3, R6) add about nothing to price; R1 and R2 can't be replayed from candles.

**Exploratory, not preregistered, and not evidence of skill: timing within the day.** Harbor's in-window fills compared with a TWAP that spends exactly the same dollars on the same days: Harbor cheaper in 14 of 14, median -61.6 bps. **The same comparison on price paths with every 5-minute return's sign flipped at random** (nothing to predict) gives medians of -64.4, -104.9, -100.8, -90.0, -81.9 bps over 5 seeds, with Harbor "cheaper" in 14/14, 14/14, 13/14, 13/14, 14/14. The benchmark is handed Harbor's realized daily dollars, which already depend on the path, so it favours Harbor by construction. Harbor's real-data figure is no better than this null: **the backtest shows no timing skill.**

**Exploratory, not preregistered: the whole comparison with each pool's in-window trend removed** (tested pools): Harbor cheaper than TWAP in **4 of 14** pools (median 152.1 bps; significantly better 3, significantly worse 0); cheaper than one-shot in **5 of 14** (median 100.9 bps). (The same-dollars comparison on these paths: -90.3 bps median, subject to the same built-in bias.) Steps (mean): caps and deferral 61.4, premium rule 57.2, guards 4.6. Harbor's in-window fills there averaged -588.8 bps vs the window VWAP and its forced fills 190.3 bps (medians). Removing a fitted trend from a crash leaves a residual at the window end that the one-day forced completion absorbs, so treat this as inconclusive, not as "Harbor loses".

Execution cost against each fill's own arrival price (tested pools, median bps; includes Harbor's own displacement): one-shot 57.1, TWAP 34.5, Harbor 40.9.

**At treasury scale the caps cost money.** At a fixed $10k/day: Harbor cheaper than TWAP in **8 of 20** pools (median 1274.0 bps; significantly better 2, significantly worse 4); cheaper than one-shot in **8 of 20** (median 357.3 bps). The caps push most of that budget past the window, and the one-day forced completion then moves thin pools hard. A live desk would not force it: unspent budget beyond the carry cap stays in the treasury, and `npm run mandate` flags such a budget as not feasible before anyone signs.

- October (labelled in-sample; nothing was tuned): Harbor cheaper than TWAP in **17 of 20** pools (median -432.4 bps; significantly better 6, significantly worse 0); cheaper than one-shot in **18 of 20** (median -470.1 bps).
- November (out-of-sample): Harbor cheaper than TWAP in **12 of 20** pools (median -165.6 bps; significantly better 1, significantly worse 0); cheaper than one-shot in **15 of 20** (median -229.6 bps).
- Fixed $1k/day: Harbor cheaper than TWAP in **10 of 20** pools (median -145.1 bps; significantly better 3, significantly worse 1); cheaper than one-shot in **11 of 20** (median -158.0 bps).
- Fixed $10k/day: Harbor cheaper than TWAP in **8 of 20** pools (median 1274.0 bps; significantly better 2, significantly worse 4); cheaper than one-shot in **8 of 20** (median 357.3 bps).

Average share of spend in reverted spikes: one-shot 3.27%, TWAP 3.21%, Harbor 1.61%. On the tested pools, by step: sizing only 4.98%, with the premium rule 2.36%, with the guards 2.29% (TWAP 4.57%). The reduction comes from the premium rule, which refuses buys well above the 7-day VWAP, and a spike is a buy at 5% or more over the 24h VWAP, so this is the rule doing what it says rather than an independent outcome; the R3 spike guard adds about nothing. With each pool's trend removed the shares are Harbor 2.63% vs TWAP 5.43%, so it isn't drift, but the premium rule's step costs 57.2 bps (mean) on those paths.

Realized participation (Harbor caps the expected and trailing volume, which it can't see ahead): on the tested pools, median over pools of the 95th-percentile slice / slot volume 134.8%; 43.5% of Harbor's in-window fills were above 5% of their slot's realized volume (TWAP 52.0%), and 9.8% landed in 5-minute slots with no other recorded volume (TWAP 26.8%). The $1 minimum slice overrides the participation cap in thin pools.
Slices above 5% of their slot's realized volume, all 20 pools (counts): Harbor 16694, TWAP 77395, one-shot 23342.

Guards that ran in c2: PX, R3, R6. Not run: R1 (needs a liquidity-event history for the window; depth is reconstructed from candles instead); R2 (needs per-trade data for the window; candles carry no wallets); R4 (needs a historical route quote; not reconstructible); R0 (historical data is never stale); R5 (token authorities unchanged in window).

## Every pool

Price columns are the average price paid vs the window VWAP, in bps (lower is better). Differences are Harbor (c2) minus the other strategy, in bps of average price, with a day-block bootstrap 95% CI; negative means Harbor paid less.

| Pool | Band | B_d | One-shot | TWAP | Harbor | Harbor − TWAP | Harbor − one-shot | Spike spend Harbor / TWAP | Cheapest | Why |
|---|---|---|---|---|---|---|---|---|---|---|
| crypto / SOL | $50k-250k | $118 | -1358.7 | -1369.1 | -1600.1 | -267.6 [-956.1, 899.8] | -279.3 [-968.7, 886.9] | 0.4% / 0.8% | harbor | lower average price, mostly from spending later; difference vs TWAP not significant (CI crosses 0) |
| BUILD / SOL | $50k-250k | $44 | -743.3 | -743.8 | -2490.8 | -1887.4 [-2262.8, 1290.3] | -1887.8 [-2263.2, 1288.7] | 0.0% / 0.1% | harbor | 93% of Harbor's budget was bought after the window (forced completion), so the price gap is mostly when, not how; the premium rule deferred spending into lower prices (in a falling market this is largely drift); difference vs TWAP not significant (CI crosses 0) |
| ALPHA / SOL | $50k-250k | $33 | -2680.6 | -2670.8 | -3123.5 | -617.6 [-1313.0, 631.6] | -605.1 [-1302.9, 645.5] | 2.8% / 9.9% | harbor | TWAP spent 9.9% in reverted spikes vs Harbor 2.8%; the premium rule deferred spending into lower prices (in a falling market this is largely drift); difference vs TWAP not significant (CI crosses 0) |
| CODEC / SOL | $50k-250k | $1482 | -2164.8 | -2261.0 | -2743.1 | -622.9 [-1982.7, 1381.1] | -738.0 [-2078.0, 1240.8] | 6.6% / 9.2% | harbor | one-shot paid 82 bps more in modeled impact; TWAP spent 9.2% in reverted spikes vs Harbor 6.6%; the premium rule deferred spending into lower prices (in a falling market this is largely drift); difference vs TWAP not significant (CI crosses 0) |
| GOLD / SOL | $50k-250k | $69 | -464.7 | -465.8 | -649.6 | -192.8 [-516.7, 6.0] | -194.0 [-519.6, 3.9] | 0.1% / 1.6% | harbor | TWAP spent 1.6% in reverted spikes vs Harbor 0.1%; the premium rule deferred spending into lower prices (in a falling market this is largely drift); difference vs TWAP not significant (CI crosses 0) |
| CRED / USDC | $250k-1M | $231 | 196.1 | 177.9 | -711.6 | -873.9 [-1132.1, 306.0] | -890.2 [-1146.5, 289.4] | 0.0% / 0.6% | harbor | 78% of Harbor's budget was bought after the window (forced completion), so the price gap is mostly when, not how; TWAP spent 0.6% in reverted spikes vs Harbor 0.0%; the premium rule deferred spending into lower prices (in a falling market this is largely drift); difference vs TWAP not significant (CI crosses 0) |
| jobcoin / SOL | $250k-1M | $27 | -4231.3 | -4219.8 | -2533.0 | 2918.3 [-736.2, 5972.8] | 2943.9 [-717.5, 6009.7] | 0.4% / 2.6% | oneshot | 49% of the budget went to forced completion after the window; the premium rule deferred buying into a rising market; difference vs TWAP not significant (CI crosses 0) |
| PUMPCADE / SOL | $250k-1M | $820 | -654.6 | -686.7 | -637.5 | 52.8 [-334.0, 429.4] | 18.3 [-363.8, 392.5] | 2.7% / 9.2% | twap | 35% of the budget went to forced completion after the window; the premium rule deferred buying into a rising market; difference vs TWAP not significant (CI crosses 0) |
| CRUSH / SOL | $250k-1M | $10 | 990.9 | -618.0 | 1932.6 | 2718.5 [n/a, n/a] | 856.8 [n/a, n/a] | 0.0% / 0.3% | twap | not a test of Harbor's rules: its caps never let a slice through, so 100% of the budget was bought in the day after the window |
| TripleT / SOL | $250k-1M | $2522 | -3616.9 | -3725.6 | -3681.8 | 69.8 [-1037.7, 1160.4] | -101.6 [-1185.3, 979.3] | 7.7% / 7.6% | twap | 9% of the budget went to forced completion after the window; the premium rule deferred buying into a rising market; difference vs TWAP not significant (CI crosses 0) |
| CATE / SOL | $1M-5M | $24600 | -2978.2 | -3201.1 | -3660.9 | -676.4 [-1909.6, 430.4] | -972.4 [-2154.1, 99.9] | 6.5% / 7.6% | harbor | one-shot paid 266 bps more in modeled impact; TWAP spent 7.6% in reverted spikes vs Harbor 6.5%; the premium rule deferred spending into lower prices (in a falling market this is largely drift); difference vs TWAP not significant (CI crosses 0) |
| MET / USDC | $1M-5M | $2210 | -1467.2 | -1484.3 | -3344.5 | -2184.5 [-3266.4, 749.2] | -2200.2 [-3281.1, 724.7] | 0.2% / 2.5% | harbor | TWAP spent 2.5% in reverted spikes vs Harbor 0.2%; the premium rule deferred spending into lower prices (in a falling market this is largely drift); difference vs TWAP not significant (CI crosses 0) |
| neet / SOL | $1M-5M | $3558 | -580.8 | -629.9 | -943.5 | -334.7 [-679.6, -95.0] | -385.1 [-729.9, -145.7] | 2.0% / 6.6% | harbor | one-shot paid 49 bps more in modeled impact; TWAP spent 6.6% in reverted spikes vs Harbor 2.0%; the premium rule deferred spending into lower prices (in a falling market this is largely drift) |
| TROLL / SOL | $1M-5M | $5597 | -487.5 | -542.3 | -526.1 | 17.1 [-263.3, 282.5] | -40.6 [-319.5, 222.6] | 2.5% / 3.8% | twap | deep pool: impact ≈ 0, so pacing adds little; 7% of the budget went to forced completion after the window; the premium rule deferred buying into a rising market; difference vs TWAP not significant (CI crosses 0) |
| PUMP / USDC | $5M+ | $37720 | -1522.9 | -1554.3 | -1921.6 | -434.9 [-939.7, 2.3] | -470.3 [-973.2, -35.4] | 0.2% / 1.9% | harbor | one-shot paid 30 bps more in modeled impact; TWAP spent 1.9% in reverted spikes vs Harbor 0.2%; the premium rule deferred spending into lower prices (in a falling market this is largely drift); difference vs TWAP not significant (CI crosses 0) |
| DOGEFATHER / SOL (collapsed) | collapsed (<$50k today) | $10 | -445.0 | -433.7 | -3675.8 | -3389.1 [n/a, n/a] | -3381.3 [n/a, n/a] | 0.0% / 0.0% | harbor | not a test of Harbor's rules: its caps never let a slice through, so 100% of the budget was bought in the day after the window |
| GTA6 / SOL (collapsed) | collapsed (<$50k today) | $10 | 10213.0 | 570.2 | 41188.7 | 38427.2 [n/a, n/a] | 15324.6 [n/a, n/a] | 0.0% / 0.1% | twap | not a test of Harbor's rules: its caps never let a slice through, so 100% of the budget was bought in the day after the window |
| FISTFLOOR / USDC (collapsed) | collapsed (<$50k today) | $10 | -172.5 | -216.6 | -1765.1 | -1582.8 [n/a, n/a] | -1620.5 [n/a, n/a] | 0.0% / 0.0% | harbor | not a test of Harbor's rules: its caps never let a slice through, so 100% of the budget was bought in the day after the window |
| TODE / SOL (collapsed) | collapsed (<$50k today) | $10 | -1717.3 | -1704.6 | -3838.2 | -2572.0 [n/a, n/a] | -2560.6 [n/a, n/a] | 0.0% / 0.0% | harbor | not a test of Harbor's rules: its caps never let a slice through, so 100% of the budget was bought in the day after the window |
| ONBOARD / SOL (collapsed) | collapsed (<$50k today) | $10 | -98.3 | -87.6 | -2795.5 | -2731.9 [n/a, n/a] | -2724.0 [n/a, n/a] | 0.0% / 0.0% | harbor | not a test of Harbor's rules: its caps never let a slice through, so 100% of the budget was bought in the day after the window |

No pool was dropped.

## Deviations from the plan

- Amendment 2: the keyless dex listings held almost no pool old enough for a warm-up; base tokens from the network listing and their pools were added as candidates.
- Amendment 3: B_d floor of $10/day; drop rule as written (no warm-up data only); empty days count as zero volume; depth inputs from one moment; small budgets fire minimum slices.
- Amendment 4: with the Analyst key, live established pools from megafilter were added, and a drawn pool must have traded on at least 14 of the 28 warm-up days (17 draws skipped, all listed in prereg/universe.json).
- Skip efficacy compares mid prices (the later fills' fee and impact would have been paid at the skip too); fixed before any run, after review.
- Price series are extended flat after a pool's last trade so every strategy spends its whole budget; fixed before any run, after review.
- Survivorship: amendment 4's live pools come from megafilter sorted by today's 24h volume with reserves of at least $50k today, so the live bands are pools that survived the window. The collapsed band is the only counterweight, and its five pools were too thin for Harbor to buy at all.
- Universe size: the plan asked for 23 pools (5, 5, 5, 3 and 5 by band). The $1M-5M band had five eligible draws and one was skipped for not trading at the window start, and the $5M+ band drew only the forced PUMP pool, so 20 were selected (all draws in prereg/universe.json).
- Dates: the amendments' headings are in IST (UTC+5:30), the commit timezone; in UTC every amendment was committed on 10 Dec 2026, before the first results were committed (20:40 UTC).
- Timing: the plan was committed on 10 Dec 2026, after the window (Oct-Nov 2026) had closed and its market moves were public, but before this repo fetched any window data.
- After the first run (reported in the git history), an independent review found the headline misleading; these were added without changing any preregistered number: the tested/untested split, CIs marked not estimable when one side spends on too few days, modeled impact including Harbor's own displacement, the additive ablation, the same-dollars matched TWAP, and a detrend limited to the window.
- A second review showed the same-dollars matched TWAP favours Harbor by construction (it wins as much on sign-flipped paths with nothing to predict); the sign-flip null was added and the matched comparison is no longer presented as evidence.
- Candles for six pools, three of them later selected, were fetched during the first selection attempt (before amendment 4 was committed); no strategy had been simulated on them.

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
