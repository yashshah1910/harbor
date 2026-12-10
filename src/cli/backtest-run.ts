// Step 3: run the pre-registered backtest on the fetched data and write
// results/results.json, results/RESULTS.md and web/data/backtest.json.
//   npm run backtest:run            # needs data/backtest/pools (npm run backtest:fetch)
//   npm run backtest:run -- --cached # print the committed results without any data or key
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { demoMandate, mandateHash } from "../core/mandate.js";
import { adtv, median } from "../core/stats.js";
import { btConfig, runPool, summarize, type PoolResult } from "../backtest/report.js";
import type { PoolSeries } from "../backtest/engine.js";
import { bold, dim, flag, green, yellow } from "./common.js";
import { canonicalJson, sha256Hex } from "../core/hash.js";
import { execSync } from "node:child_process";

const plan = JSON.parse(readFileSync("prereg/plan.json", "utf8"));
const OUT = "results/results.json";

function printSummary(res: any) {
  const s = res.headline.summary;
  const dr = res.drivers;
  console.log(bold(`\nHarbor backtest · ${res.window} · ${s.pools} pools · budget = 0.5% of pre-window median daily volume`));
  console.log(`Harbor (c2) cheaper than TWAP in ${s.harborAheadOfTwap}/${s.pools} pools (median ${s.medianC2VsTwapBps.toFixed(1)} bps; significant: ${s.significantlyBetterThanTwap} better, ${s.significantlyWorseThanTwap} worse)`);
  console.log(`Harbor (c2) cheaper than one-shot in ${s.harborAheadOfOneshot}/${s.pools} pools (median ${s.medianC2VsOneshotBps.toFixed(1)} bps)`);
  console.log(`Slices over 5% of slot volume: Harbor ${s.slicesOver5pctHarbor}, TWAP ${s.slicesOver5pctTwap}, one-shot ${s.slicesOver5pctOneshot}`);
  if (dr) {
    console.log(`But: median pool moved ${(dr.medianWindowReturn * 100).toFixed(1)}% over the window; Harbor's median forced-completion share ${(dr.medianForcedShare.c2 * 100).toFixed(0)}%.`);
    console.log(`Ablation (median bps): caps/deferral ${dr.capsAndDeferral.toFixed(0)}, premium rule ${dr.premiumRule.toFixed(0)}, guards ${dr.guards.toFixed(0)}.`);
    const x = res.exploratoryDetrended.summary;
    console.log(`Exploratory, detrended prices: Harbor cheaper than TWAP in ${x.harborAheadOfTwap}/${x.pools} (median ${x.medianC2VsTwapBps.toFixed(1)} bps).`);
  }
  console.log(dim(`results: ${OUT} · details: results/RESULTS.md · Data by CoinGecko API`));
}

if (flag("cached")) {
  if (!existsSync(OUT)) throw new Error(`${OUT} not found`);
  printSummary(JSON.parse(readFileSync(OUT, "utf8")));
  process.exit(0);
}

const dir = "data/backtest/pools";
if (!existsSync(dir)) throw new Error("no fetched data: run `npm run backtest:fetch` first, or `npm run backtest:run -- --cached`");
const uni = JSON.parse(readFileSync("prereg/universe.json", "utf8"));
const m = demoMandate();
const W0 = Date.parse(plan.windowStart) / 1000;
const W1 = Date.parse(plan.windowEnd) / 1000;
const SPLIT = Date.parse(plan.splitAt) / 1000;

interface Loaded {
  series: PoolSeries;
  preMedian: number;
  snapAt: number;
  dropped?: string;
}
// Pinned inputs: the depth model needs each pool's reserve snapshot, which changes every block. The first run
// writes results/inputs.json (committed) with each snapshot and a hash of the candles; later runs use those
// snapshots, so a fresh clone that re-fetches reproduces the published depth, and any drift in the candles
// themselves is reported instead of silently changing the numbers.
const INPUTS = "results/inputs.json";
const pinned: Record<string, { snapshot: any; candlesSha256: string; candles: number }> | null = existsSync(INPUTS) ? JSON.parse(readFileSync(INPUTS, "utf8")).pools : null;
const inputs: Record<string, { snapshot: any; candlesSha256: string; candles: number }> = {};
const drift: string[] = [];
const loaded: Loaded[] = [];
const dropped: { address: string; name: string; reason: string }[] = [];
for (const sel of uni.selected) {
  const path = `${dir}/${sel.address}.json`;
  if (!existsSync(path)) {
    dropped.push({ address: sel.address, name: sel.name, reason: "fetch failed" });
    continue;
  }
  const j = JSON.parse(readFileSync(path, "utf8"));
  const candles = j.candles.filter((c: any) => c.c > 0);
  // As preregistered: drop a pool only if it has no candles before the window start.
  if (!candles.length || candles[0].t >= W0) {
    dropped.push({ address: sel.address, name: sel.name, reason: "no candles before the window start (no warm-up)" });
    continue;
  }
  const pin = pinned?.[sel.address];
  const candlesSha256 = sha256Hex(canonicalJson(candles));
  if (pin && pin.candlesSha256 !== candlesSha256) drift.push(`${sel.name} (${pin.candles} → ${candles.length} candles)`);
  const snap = pin?.snapshot ?? { y: j.snapshot.y, quotePriceUsd: j.snapshot.quotePriceUsd, basePriceUsd: j.snapshot.basePriceUsd, reserveUsd: j.snapshot.reserveUsd, fetchedAt: j.snapshot.prov?.fetchedAt ?? null };
  inputs[sel.address] = { snapshot: snap, candlesSha256, candles: candles.length };
  const yNowUsd = snap.y * (Number.isFinite(snap.quotePriceUsd) ? snap.quotePriceUsd : 1);
  // P_now must be the price at the moment y_now was read (the snapshot), not the last candle of the window.
  const priceNow = Number.isFinite(snap.basePriceUsd) && snap.basePriceUsd > 0 ? snap.basePriceUsd : candles[candles.length - 1].c;
  const preMedian = adtv(candles, 300, W0, 28);
  const snapAt = typeof snap.fetchedAt === "number" ? snap.fetchedAt : W1;
  loaded.push({ series: { address: sel.address, name: sel.name, dex: sel.dex, band: sel.band, dead: sel.dead, candles, yNowUsd, priceNow }, preMedian, snapAt });
}
// Turnover model for collapsed pools: k = median(y / ADTV_28d) over the healthy pools, both taken at the
// window end (depth there from the same constant-L model: y_W1 = y_now · sqrt(P_W1 / P_now)), so the
// reserve and the volume describe the same moment.
const healthy = loaded.filter((l) => !l.series.dead);
const ks = healthy
  .map((l) => {
    const c = l.series.candles;
    const pW1 = [...c].reverse().find((x) => x.t + 300 <= W1)?.c ?? c[c.length - 1].c;
    const yW1 = l.series.yNowUsd * Math.sqrt(pW1 / l.series.priceNow);
    return yW1 / adtv(c, 300, W1, 28);
  })
  .filter((x) => Number.isFinite(x) && x > 0);
const turnoverK = median(ks);
for (const l of loaded) if (l.series.dead) l.series.turnoverK = turnoverK;

const seed = plan.bootstrapSeed;
const runSet = (over: any, budget: (l: Loaded) => number, window: [number, number] = [W0, W1], set: Loaded[] = loaded) =>
  set.map((l) => {
    const r = runPool(l.series, btConfig(m, plan, { ...over, windowStart: window[0], windowEnd: window[1], dailyBudget: budget(l) }), seed);
    r.preWindowMedianDailyVolume = l.preMedian;
    return r;
  });
const scaled = (l: Loaded) => Math.max(10, plan.budgetShareOfPreWindowMedianVolume * l.preMedian);

if (pinned) console.log(dim(`using the pinned reserve snapshots in ${INPUTS}`));
if (drift.length) console.log(yellow(`candles differ from the published run for ${drift.length} pool(s): ${drift.join(", ")}`));
console.log(`Running ${loaded.length} pools (dropped ${dropped.length}); turnover k = ${turnoverK.toFixed(2)}`);
const headline = runSet({}, scaled);
console.log(green("headline done"));
const october = runSet({}, scaled, [W0, SPLIT]);
const november = runSet({}, scaled, [SPLIT, W1]);
const fixed: Record<string, ReturnType<typeof summarize>> = {};
for (const b of plan.fixedBudgets) fixed[`$${b}/day`] = summarize(runSet({}, () => b));
console.log(green("splits and fixed budgets done"));
const sens: { param: string; value: string; medianC2VsTwapBps: number; harborAheadOfTwap: number; medianC2VsOneshotBps: number }[] = [];
const sensRow = (param: string, value: string, rs: PoolResult[]) => {
  const s = summarize(rs);
  sens.push({ param, value, medianC2VsTwapBps: s.medianC2VsTwapBps, harborAheadOfTwap: s.harborAheadOfTwap, medianC2VsOneshotBps: s.medianC2VsOneshotBps });
};
for (const d of plan.sensitivity.depthMult) sensRow("depth ×", String(d), runSet({ depthMult: d }, scaled));
for (const t of plan.sensitivity.tauSeconds) sensRow("τ", String(t), runSet({ tauSec: t === "permanent" ? Infinity : t }, scaled));
for (const p of plan.sensitivity.premiumMax) sensRow("π_max", String(p), loaded.map((l) => runPool(l.series, btConfig({ ...m, premiumMax: p }, plan, { dailyBudget: scaled(l) }), seed)));
console.log(green("sensitivity done"));

// ---- What drives the result (computed from the preregistered runs; nothing new is simulated here) ----
const med = (xs: number[]) => median(xs.filter((x) => Number.isFinite(x)));
const H = headline;
const firstLast = (c: PoolSeries["candles"]) => {
  const inW = c.filter((x) => x.t >= W0 && x.t + 300 <= W1);
  return inW.length ? inW[inW.length - 1].c / inW[0].o - 1 : NaN;
};
const drivers = {
  medianWindowReturn: med(loaded.map((l) => firstLast(l.series.candles))),
  poolsDownOverWindow: loaded.filter((l) => firstLast(l.series.candles) < 0).length,
  medianForcedShare: { c0: med(H.map((p) => p.c0.forcedUsd / p.c0.usd)), c1: med(H.map((p) => p.c1.forcedUsd / p.c1.usd)), c2: med(H.map((p) => p.c2.forcedUsd / p.c2.usd)) },
  poolsMostlyForced: H.filter((p) => p.c2.forcedUsd / p.c2.usd > 0.5).length,
  // Steps of the ablation, median across pools, in bps of average price vs the window VWAP (negative = cheaper).
  capsAndDeferral: med(H.map((p) => p.c0.vsVwapBps - p.twap.vsVwapBps)),
  premiumRule: med(H.map((p) => p.c1.vsVwapBps - p.c0.vsVwapBps)),
  guards: med(H.map((p) => p.c2.vsVwapBps - p.c1.vsVwapBps)),
  // Execution cost against each fill's own arrival price: free of market drift.
  medianIsBps: { oneshot: med(H.map((p) => p.oneshot.isMeanBps)), twap: med(H.map((p) => p.twap.isMeanBps)), c2: med(H.map((p) => p.c2.isMeanBps)) },
  medianCostBps: { oneshot: med(H.map((p) => p.oneshot.costBps)), twap: med(H.map((p) => p.twap.costBps)), c2: med(H.map((p) => p.c2.costBps)) },
};

// ---- Exploratory, NOT preregistered: the same runs on detrended prices ----
// Each pool's log-price trend over the window is removed (pivoting at the reserve snapshot, so today's
// price and depth are unchanged; constant-L depth follows the detrended price). A strategy that wins here
// does so by timing within the path, not by waiting out a falling market.
function detrended(l: Loaded): Loaded {
  const inW = l.series.candles.filter((x) => x.t >= W0 && x.t < W1 && x.c > 0);
  const n = inW.length;
  const mt = inW.reduce((a, x) => a + x.t, 0) / n;
  const my = inW.reduce((a, x) => a + Math.log(x.c), 0) / n;
  const beta = inW.reduce((a, x) => a + (x.t - mt) * (Math.log(x.c) - my), 0) / inW.reduce((a, x) => a + (x.t - mt) ** 2, 0);
  const f = (t: number) => Math.exp(-beta * (t - l.snapAt));
  const candles = l.series.candles.map((x) => ({ ...x, o: x.o * f(x.t), h: x.h * f(x.t), l: x.l * f(x.t), c: x.c * f(x.t), v: x.v }));
  return { ...l, series: { ...l.series, candles } };
}
const flatSet = loaded.map(detrended);
const flat = runSet({}, scaled, [W0, W1], flatSet);
const flatSummary = summarize(flat);
const flatDrivers = {
  capsAndDeferral: med(flat.map((p) => p.c0.vsVwapBps - p.twap.vsVwapBps)),
  premiumRule: med(flat.map((p) => p.c1.vsVwapBps - p.c0.vsVwapBps)),
  guards: med(flat.map((p) => p.c2.vsVwapBps - p.c1.vsVwapBps)),
  // Where the loss comes from: impact paid in-window vs in the forced completion (one day for what was left).
  medianCostBps: { twap: med(flat.map((p) => p.twap.costBps)), c2: med(flat.map((p) => p.c2.costBps)) },
  medianForcedShareC2: med(flat.map((p) => p.c2.forcedUsd / p.c2.usd)),
  medianC2InWindowVsVwapBps: med(flat.map((p) => p.c2.inWindowVsVwapBps ?? NaN)),
  medianC2ForcedVsVwapBps: med(flat.map((p) => p.c2.forcedVsVwapBps ?? NaN)),
  poolsAheadWhenUnder10pctForced: flat.filter((p) => p.c2.forcedUsd / p.c2.usd < 0.1 && p.c2.vsVwapBps < p.twap.vsVwapBps).length,
  poolsUnder10pctForced: flat.filter((p) => p.c2.forcedUsd / p.c2.usd < 0.1).length,
};
console.log(green("drivers and the exploratory detrended run done"));

const commit = (() => {
  try {
    return execSync("git rev-parse --short HEAD").toString().trim();
  } catch {
    return "unknown";
  }
})();
const res = {
  generatedAt: new Date().toISOString(),
  codeCommit: commit,
  mandateHash: mandateHash(m),
  window: `${plan.windowStart.slice(0, 10)} → ${plan.windowEnd.slice(0, 10)}`,
  dataTier: uni.tier,
  guardsInC2: ["PX", "R3", "R6"],
  guardsNotRun: { R1: "needs a liquidity-event history for the window; depth is reconstructed from candles instead", R2: "needs per-trade data for the window; candles carry no wallets", R4: "needs a historical route quote; not reconstructible", R0: "historical data is never stale", R5: "token authorities unchanged in window" },
  turnoverK,
  dropped,
  inputs: { pinned: !!pinned, candleDrift: drift },
  deviations: [
    "Amendment 2: the keyless dex listings held almost no pool old enough for a warm-up; base tokens from the network listing and their pools were added as candidates.",
    "Amendment 3: B_d floor of $10/day; drop rule as written (no warm-up data only); empty days count as zero volume; depth inputs from one moment; small budgets fire minimum slices.",
    "Amendment 4: with the Analyst key, live established pools from megafilter were added, and a drawn pool must have traded on at least 14 of the 28 warm-up days (17 draws skipped, all listed in prereg/universe.json).",
    "Skip efficacy compares mid prices (the later fills' fee and impact would have been paid at the skip too); fixed before any run, after review.",
    "Price series are extended flat after a pool's last trade so every strategy spends its whole budget; fixed before any run, after review.",
  ],
  headline: { summary: summarize(headline), pools: headline },
  drivers,
  exploratoryDetrended: { note: "not preregistered: each pool's log-price trend over the window removed", summary: flatSummary, drivers: flatDrivers },
  october: { summary: summarize(october), pools: october },
  november: { summary: summarize(november), pools: november },
  fixedBudgets: fixed,
  sensitivity: sens,
  assumptions: {
    fill: "open of the 5-min candle containing the decision time + CPMM premium on reconstructed depth + own transient impact (τ = 30 min)",
    depth: "constant-L from today's reserves: y_t = y_now · sqrt(P_t/P_now); collapsed pools floored at k × ADTV_28d(t)",
    feeBps: plan.feeBps,
    fixedCostUsd: plan.fixedCostUsd,
    lagSeconds: plan.lagSeconds,
    caveats: ["SOL-quoted depth ignores SOL/USD moves", "no arbitrage refill between slices", "no feedback from other traders", "price path is single and historical"],
  },
};
mkdirSync("results", { recursive: true });
writeFileSync(OUT, JSON.stringify(res, null, 1));
if (!pinned) writeFileSync(INPUTS, JSON.stringify({ note: "reserve snapshots used by the depth model, and candle hashes, pinned at the first run", pools: inputs }, null, 1));
mkdirSync("web/data", { recursive: true });
writeFileSync("web/data/backtest.json", JSON.stringify(res));
writeFileSync("results/RESULTS.md", renderMarkdown(res));
printSummary(res);

function renderMarkdown(r: typeof res): string {
  const f = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : "n/a");
  const ci = (c: { diffBps: number; lo: number; hi: number }) => `${f(c.diffBps)} [${f(c.lo)}, ${f(c.hi)}]`;
  const rows = r.headline.pools
    .map(
      (p: PoolResult) =>
        `| ${p.name}${p.dead ? " (collapsed)" : ""} | ${p.band} | $${f(p.dailyBudget, 0)} | ${f(p.oneshot.vsVwapBps)} | ${f(p.twap.vsVwapBps)} | ${f(p.c2.vsVwapBps)} | ${ci(p.c2VsTwap)} | ${ci(p.c2VsOneshot)} | ${f(p.c2.spikeShare * 100)}% / ${f(p.twap.spikeShare * 100)}% | ${p.winner} | ${p.reason} |`,
    )
    .join("\n");
  const sum = (s: any) =>
    `Harbor cheaper than TWAP in **${s.harborAheadOfTwap} of ${s.pools}** pools (median ${f(s.medianC2VsTwapBps)} bps; significantly better ${s.significantlyBetterThanTwap}, significantly worse ${s.significantlyWorseThanTwap}); cheaper than one-shot in **${s.harborAheadOfOneshot} of ${s.pools}** (median ${f(s.medianC2VsOneshotBps)} bps).`;
  const ab = r.headline.pools.map((p: PoolResult) => `| ${p.name} | ${f(p.c0.vsVwapBps)} | ${f(p.c1.vsVwapBps)} | ${f(p.c2.vsVwapBps)} | ${p.skipEfficacy.skips} | ${p.skipEfficacy.saved}/${p.skipEfficacy.cost} | ${f(p.skipEfficacy.usdWeightedBps)} |`).join("\n");
  return `# Harbor backtest results

Generated ${r.generatedAt} from commit \`${r.codeCommit}\` · data tier: ${r.dataTier} · window ${r.window} · mandate \`${r.mandateHash.slice(0, 8)}\`.
Plan: [prereg/PREREGISTRATION.md](../prereg/PREREGISTRATION.md) (committed before the first data fetch; the amendments below were each written before any strategy was simulated).
Data by CoinGecko API (onchain pool OHLCV, reserves).

## Headline

${sum(r.headline.summary)}

### Read this before the headline: most of the gap is a falling market

- The median pool moved ${f(r.drivers.medianWindowReturn * 100)}% over the window, and ${r.drivers.poolsDownOverWindow} of ${r.headline.summary.pools} pools fell. Any strategy that spends later wins in a falling market.
- Harbor's caps make it spend later. The median share of the budget left to forced completion after the window: c0 (sizing only) ${f(r.drivers.medianForcedShare.c0 * 100)}%, c1 ${f(r.drivers.medianForcedShare.c1 * 100)}%, Harbor (c2) ${f(r.drivers.medianForcedShare.c2 * 100)}%. In ${r.drivers.poolsMostlyForced} pools Harbor spent most of its budget in forced completion, because the participation and impact caps kept nearly every slice under the minimum.
- Splitting Harbor − TWAP into the ablation steps (median across pools, bps): caps and deferral (c0 − TWAP) ${f(r.drivers.capsAndDeferral)}, premium rule (c1 − c0) ${f(r.drivers.premiumRule)}, guards (c2 − c1) ${f(r.drivers.guards)}.
- Execution cost against each fill's own arrival price, which drift doesn't touch (median, bps): one-shot ${f(r.drivers.medianIsBps.oneshot)}, TWAP ${f(r.drivers.medianIsBps.twap)}, Harbor ${f(r.drivers.medianIsBps.c2)}. Modeled impact + fee + fixed cost (median, bps): one-shot ${f(r.drivers.medianCostBps.oneshot)}, TWAP ${f(r.drivers.medianCostBps.twap)}, Harbor ${f(r.drivers.medianCostBps.c2)}.
- **Exploratory, not preregistered:** with each pool's price trend removed, ${sum(r.exploratoryDetrended.summary)} Ablation steps there: caps and deferral ${f(r.exploratoryDetrended.drivers.capsAndDeferral)}, premium rule ${f(r.exploratoryDetrended.drivers.premiumRule)}, guards ${f(r.exploratoryDetrended.drivers.guards)}. The caps left a median ${f(r.exploratoryDetrended.drivers.medianForcedShareC2 * 100)}% of the budget to the preregistered forced completion, one day after the window. Modeled costs are close (Harbor ${f(r.exploratoryDetrended.drivers.medianCostBps.c2)} bps median, TWAP ${f(r.exploratoryDetrended.drivers.medianCostBps.twap)}), so the gap is price, not impact: Harbor's in-window fills averaged ${f(r.exploratoryDetrended.drivers.medianC2InWindowVsVwapBps)} bps vs the window VWAP and its forced fills ${f(r.exploratoryDetrended.drivers.medianC2ForcedVsVwapBps)} bps (medians).${r.exploratoryDetrended.drivers.poolsUnder10pctForced ? ` In the ${r.exploratoryDetrended.drivers.poolsUnder10pctForced} pools where Harbor finished at least 90% of its budget inside the window, it was cheaper than TWAP in ${r.exploratoryDetrended.drivers.poolsAheadWhenUnder10pctForced}.` : ""} The in-window figure is selected by the premium rule (it buys only below π_max over the 7-day VWAP), so it is not a strategy return on its own. A live desk does not force completion: unspent budget beyond the carry cap stays in the treasury.

What the preregistered numbers do support: Harbor kept its own participation and premium limits on every planned slice, and spent less in reverted spikes. What they don't support: that Harbor's rules buy several percent cheaper in general. Most of that came from waiting while prices fell.

- October (labelled in-sample; nothing was tuned): ${sum(r.october.summary)}
- November (out-of-sample): ${sum(r.november.summary)}
- Fixed $1k/day: ${sum(r.fixedBudgets["$1000/day"])}
- Fixed $10k/day: ${sum(r.fixedBudgets["$10000/day"])}

Average share of spend in reverted spikes: one-shot ${f(r.headline.summary.spikeShare.oneshot * 100, 2)}%, TWAP ${f(r.headline.summary.spikeShare.twap * 100, 2)}%, Harbor ${f(r.headline.summary.spikeShare.c2 * 100, 2)}%.
Slices above 5% of their slot's realized volume (Harbor's cap is on expected and trailing volume, which it can't see ahead): Harbor ${r.headline.summary.slicesOver5pctHarbor}, TWAP ${r.headline.summary.slicesOver5pctTwap}, one-shot ${r.headline.summary.slicesOver5pctOneshot}.

Guards that ran in c2: ${r.guardsInC2.join(", ")}. Not run: ${Object.entries(r.guardsNotRun).map(([k, v]) => `${k} (${v})`).join("; ")}.

## Every pool

Price columns are the average price paid vs the window VWAP, in bps (lower is better). Differences are Harbor (c2) minus the other strategy, in bps of average price, with a day-block bootstrap 95% CI; negative means Harbor paid less.

| Pool | Band | B_d | One-shot | TWAP | Harbor | Harbor − TWAP | Harbor − one-shot | Spike spend Harbor / TWAP | Cheapest | Why |
|---|---|---|---|---|---|---|---|---|---|---|
${rows}

${r.dropped.length ? `Dropped (pre-registered rule: no warm-up data): ${r.dropped.map((d: any) => `${d.name} (${d.reason})`).join("; ")}.` : "No pool was dropped."}

## Deviations from the plan

${r.deviations.map((d: string) => `- ${d}`).join("\n")}
${r.inputs.candleDrift.length ? `\n**Candle drift:** this run's candles differ from the pinned run for ${r.inputs.candleDrift.join(", ")}.\n` : ""}
## Ablation and skip efficacy

Skip efficacy compares the mid price at each skip with the USD-weighted mid of Harbor's fills over the next 24 hours.

| Pool | c0 sizing only | c1 + premium | c2 + guards | Skips | Saved / cost | $-weighted saving (bps) |
|---|---|---|---|---|---|---|
${ab}

## Sensitivity (median Harbor − TWAP, bps; pools where Harbor is cheaper)

| Parameter | Value | Median vs TWAP | Ahead of TWAP | Median vs one-shot |
|---|---|---|---|---|
${r.sensitivity.map((s: any) => `| ${s.param} | ${s.value} | ${f(s.medianC2VsTwapBps)} | ${s.harborAheadOfTwap} | ${f(s.medianC2VsOneshotBps)} |`).join("\n")}

## Assumptions and limits

- Fill: ${r.assumptions.fill}.
- Depth: ${r.assumptions.depth} (k = ${f(r.turnoverK, 2)}).
- Fee ${r.assumptions.feeBps} bps; fixed cost $${r.assumptions.fixedCostUsd}/slice; decision data lag ${r.assumptions.lagSeconds} s.
- ${r.assumptions.caveats.join("; ")}.
- By construction (and tested), Harbor never planned a slice above 5% of the smaller of expected and trailing slot volume, above its impact cap, or at a premium of π_max or more over the 7-day VWAP.
`;
}
