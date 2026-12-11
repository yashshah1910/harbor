// Step 3: run the pre-registered backtest on the fetched data and write
// results/results.json, results/RESULTS.md and web/data/backtest.json.
//   npm run backtest:run            # needs data/backtest/pools (npm run backtest:fetch)
//   npm run backtest:run -- --cached # print the committed results without any data or key
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { demoMandate, mandateHash } from "../core/mandate.js";
import { adtv, median } from "../core/stats.js";
import { btConfig, runPool, summarize, type PoolResult } from "../backtest/report.js";
import { rng, type PoolSeries } from "../backtest/engine.js";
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
  if (dr?.testedSummary) {
    const t = dr.testedSummary;
    console.log(`${dr.untested.length} pools never tested Harbor (no in-window buy). On the ${t.pools} tested: ahead of TWAP in ${t.harborAheadOfTwap} (median ${t.medianC2VsTwapBps.toFixed(1)} bps).`);
    console.log(`Median pool moved ${(dr.medianWindowReturn * 100).toFixed(1)}%. Steps (mean bps): caps/deferral ${dr.steps.mean.capsAndDeferral.toFixed(0)}, premium ${dr.steps.mean.premiumRule.toFixed(0)}, guards ${dr.steps.mean.guards.toFixed(0)}.`);
    const nm = res.exploratoryDetrended.drivers.nullMatched;
    console.log(`Same-dollars comparison ${dr.matched.medianBps.toFixed(1)} bps vs sign-flip null ${nm.map((x: any) => x.medianBps.toFixed(0)).join("/")} bps: no evidence of timing skill.`);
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
  loaded.push({ series: { address: sel.address, name: sel.name, dex: sel.dex, band: sel.band, dead: sel.dead, candles, yNowUsd, priceNow }, preMedian });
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

// ---- What drives the result (from the preregistered runs, plus two labelled exploratory analyses) ----
const med = (xs: number[]) => median(xs.filter((x) => Number.isFinite(x)));
const mean = (xs: number[]) => {
  const f = xs.filter((x) => Number.isFinite(x));
  return f.length ? f.reduce((a, b) => a + b, 0) / f.length : NaN;
};
const firstLast = (c: PoolSeries["candles"]) => {
  const inW = c.filter((x) => x.t >= W0 && x.t + 300 <= W1);
  return inW.length ? inW[inW.length - 1].c / inW[0].o - 1 : NaN;
};
// A pool where Harbor's caps never let a slice through tested nothing: its whole budget is the forced completion.
const tested = headline.filter((p) => p.tested);
const untested = headline.filter((p) => !p.tested);
const steps = (rs: PoolResult[]) => ({
  // Ablation steps in bps of average price vs the window VWAP (negative = cheaper). Means add up to the
  // total; medians are shown too because a few pools dominate the means.
  mean: { capsAndDeferral: mean(rs.map((p) => p.c0.vsVwapBps - p.twap.vsVwapBps)), premiumRule: mean(rs.map((p) => p.c1.vsVwapBps - p.c0.vsVwapBps)), guards: mean(rs.map((p) => p.c2.vsVwapBps - p.c1.vsVwapBps)), total: mean(rs.map((p) => p.c2.vsVwapBps - p.twap.vsVwapBps)) },
  median: { capsAndDeferral: med(rs.map((p) => p.c0.vsVwapBps - p.twap.vsVwapBps)), premiumRule: med(rs.map((p) => p.c1.vsVwapBps - p.c0.vsVwapBps)), guards: med(rs.map((p) => p.c2.vsVwapBps - p.c1.vsVwapBps)), total: med(rs.map((p) => p.c2.vsVwapBps - p.twap.vsVwapBps)) },
});
const drivers = {
  medianWindowReturn: med(loaded.map((l) => firstLast(l.series.candles))),
  poolsDownOverWindow: loaded.filter((l) => firstLast(l.series.candles) < 0).length,
  untested: untested.map((p) => ({ name: p.name, dailyBudget: p.dailyBudget, preWindowMedianDailyVolume: p.preWindowMedianDailyVolume })),
  testedSummary: summarize(tested),
  medianInWindowShare: med(tested.map((p) => p.inWindowShare)),
  steps: steps(tested),
  // Exploratory: Harbor's in-window fills vs a TWAP spending the same dollars on the same days.
  matched: {
    pools: tested.length,
    harborAhead: tested.filter((p) => p.matched && p.matched.diffBps < 0).length,
    medianBps: med(tested.map((p) => p.matched?.diffBps ?? NaN)),
    significantlyBetter: tested.filter((p) => p.matched?.estimable && p.matched.hi < 0).length,
    significantlyWorse: tested.filter((p) => p.matched?.estimable && p.matched.lo > 0).length,
  },
  // Execution cost against each fill's own arrival price (includes Harbor's own displacement): free of drift.
  medianIsBps: { oneshot: med(tested.map((p) => p.oneshot.isMeanBps)), twap: med(tested.map((p) => p.twap.isMeanBps)), c2: med(tested.map((p) => p.c2.isMeanBps)) },
  medianCostBps: { oneshot: med(tested.map((p) => p.oneshot.costBps)), twap: med(tested.map((p) => p.twap.costBps)), c2: med(tested.map((p) => p.c2.costBps)) },
};

// ---- Exploratory, NOT preregistered: the same runs with each pool's in-window trend removed ----
// The log-price trend fitted over [W0, W1] is removed inside the window only, pivoting at W0, so the warm-up
// (and with it the 7-day VWAP at the start) is untouched; after W1 the factor stays at its W1 value.
function detrended(l: Loaded): Loaded {
  const inW = l.series.candles.filter((x) => x.t >= W0 && x.t < W1 && x.c > 0);
  const n = inW.length;
  const mt = inW.reduce((a, x) => a + x.t, 0) / n;
  const my = inW.reduce((a, x) => a + Math.log(x.c), 0) / n;
  const beta = inW.reduce((a, x) => a + (x.t - mt) * (Math.log(x.c) - my), 0) / inW.reduce((a, x) => a + (x.t - mt) ** 2, 0);
  const f = (t: number) => Math.exp(-beta * (Math.min(Math.max(t, W0), W1) - W0));
  const candles = l.series.candles.map((x) => ({ ...x, o: x.o * f(x.t), h: x.h * f(x.t), l: x.l * f(x.t), c: x.c * f(x.t), v: x.v }));
  return { ...l, series: { ...l.series, candles } };
}
const flat = runSet({}, scaled, [W0, W1], loaded.map(detrended));

// ---- Null check for the matched comparison (added after review 4) ----
// Each in-window 5-minute log return's sign is flipped at random, giving a path with the same volatility and
// volumes but nothing to predict. If Harbor still "beats" the same-dollars TWAP there, the edge is built into
// the benchmark (it is handed Harbor's realized daily dollars, which depend on the path), not timing skill.
function signFlipped(l: Loaded, seed: number): Loaded {
  const r = rng(seed);
  const c = l.series.candles;
  const out = c.map((x) => ({ ...x }));
  let factor = 1; // new price / original price, carried after W1
  for (let i = 1; i < c.length; i++) {
    const t = c[i].t;
    if (t < W0) continue;
    if (t < W1) {
      const ret = Math.log(c[i].c / c[i - 1].c);
      const newC = out[i - 1].c * Math.exp(r() < 0.5 ? -ret : ret);
      factor = newC / c[i].c;
      out[i].o = out[i - 1].c;
      out[i].c = newC;
    } else {
      out[i].o = c[i].o * factor;
      out[i].c = c[i].c * factor;
    }
    out[i].h = Math.max(out[i].o, out[i].c);
    out[i].l = Math.min(out[i].o, out[i].c);
  }
  return { ...l, series: { ...l.series, candles: out } };
}
const NULL_SEEDS = [1, 2, 3, 4, 5];
const nullMatched = NULL_SEEDS.map((sd) => {
  const rs = runSet({}, scaled, [W0, W1], loaded.map((l, i) => signFlipped(l, sd * 1000 + i))).filter((p) => p.tested);
  return { seed: sd, pools: rs.length, harborAhead: rs.filter((p) => p.matched && p.matched.diffBps < 0).length, medianBps: median(rs.map((p) => p.matched?.diffBps ?? NaN).filter((x) => Number.isFinite(x))) };
});
console.log(green("sign-flip null done"));
const flatTested = flat.filter((p) => p.tested);
const flatSummary = summarize(flatTested);
const flatDrivers = {
  steps: steps(flatTested),
  matchedMedianBps: med(flatTested.map((p) => p.matched?.diffBps ?? NaN)),
  nullMatched,
  matchedHarborAhead: flatTested.filter((p) => p.matched && p.matched.diffBps < 0).length,
  medianC2InWindowVsVwapBps: med(flatTested.map((p) => p.c2.inWindowVsVwapBps ?? NaN)),
  medianC2ForcedVsVwapBps: med(flatTested.map((p) => p.c2.forcedVsVwapBps ?? NaN)),
};
console.log(green("drivers and the exploratory detrended run done"));

const commit = (() => {
  try {
    // A run from uncommitted code is stamped as such, so the stamp never names code that didn't produce it.
    const dirty = execSync("git status --porcelain -- src package.json package-lock.json prereg").toString().trim() !== "";
    return execSync("git rev-parse --short HEAD").toString().trim() + (dirty ? "-dirty" : "");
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
    "Survivorship: amendment 4's live pools come from megafilter sorted by today's 24h volume with reserves of at least $50k today, so the live bands are pools that survived the window. The collapsed band is the only counterweight, and its five pools were too thin for Harbor to buy at all.",
    "Universe size: the plan asked for 23 pools (5, 5, 5, 3 and 5 by band). The $1M-5M band had five eligible draws and one was skipped for not trading at the window start, and the $5M+ band drew only the forced PUMP pool, so 20 were selected (all draws in prereg/universe.json).",
    "Dates: the amendments' headings are in IST (UTC+5:30), the commit timezone; in UTC every amendment was committed on 10 Dec 2026, before the first results were committed (20:40 UTC).",
    "Timing: the plan was committed on 10 Dec 2026, after the window (Oct-Nov 2026) had closed and its market moves were public, but before this repo fetched any window data.",
    "After the first run (reported in the git history), an independent review found the headline misleading; these were added without changing any preregistered number: the tested/untested split, CIs marked not estimable when one side spends on too few days, modeled impact including Harbor's own displacement, the additive ablation, the same-dollars matched TWAP, and a detrend limited to the window.",
    "A second review showed the same-dollars matched TWAP favours Harbor by construction (it wins as much on sign-flipped paths with nothing to predict); the sign-flip null was added and the matched comparison is no longer presented as evidence.",
    "Candles for six pools, three of them later selected, were fetched during the first selection attempt (before amendment 4 was committed); no strategy had been simulated on them.",
  ],
  headline: { summary: summarize(headline), pools: headline },
  drivers,
  exploratoryDetrended: { note: "not preregistered: each pool's in-window log-price trend removed (warm-up untouched); tested pools only", summary: flatSummary, drivers: flatDrivers },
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
Plan: [prereg/PREREGISTRATION.md](../prereg/PREREGISTRATION.md) (committed after the window closed but before this repo fetched its data; the amendments below were each written before any strategy was simulated).
Data by CoinGecko API (onchain pool OHLCV, reserves).

## Headline

${sum(r.headline.summary)}

### Read this before the headline

**Six of the 20 pools never tested Harbor.** ${r.drivers.untested.map((u: any) => u.name).join(", ")} had a pre-window median daily volume of at most $${f(Math.max(...r.drivers.untested.map((u: any) => u.preWindowMedianDailyVolume)), 0)}. Their budget sat at the $10 floor, Harbor's caps never let a slice through, and 100% of it was bought in the day after the window. Their rows are kept (as preregistered) but they say nothing about Harbor's rules. Their CIs are marked "not estimable" when Harbor's spend sits on one day.

**On the ${r.drivers.testedSummary.pools} pools where Harbor bought in the window:** ${sum(r.drivers.testedSummary)} Harbor spent a median ${f(r.drivers.medianInWindowShare * 100, 0)}% of its budget inside the window.

**But the market fell.** The median pool moved ${f(r.drivers.medianWindowReturn * 100)}% over the window and ${r.drivers.poolsDownOverWindow} of ${r.headline.summary.pools} fell, so spending later wins. Splitting Harbor − TWAP on the tested pools (each strategy's average price vs the window VWAP, in bps, differenced; means add up, medians shown in brackets):

| Step | Mean | Median |
|---|---|---|
| Caps and deferral (c0 − TWAP) | ${f(r.drivers.steps.mean.capsAndDeferral)} | ${f(r.drivers.steps.median.capsAndDeferral)} |
| Premium rule (c1 − c0) | ${f(r.drivers.steps.mean.premiumRule)} | ${f(r.drivers.steps.median.premiumRule)} |
| Guards R3, R6 (c2 − c1) | ${f(r.drivers.steps.mean.guards)} | ${f(r.drivers.steps.median.guards)} |
| Total (c2 − TWAP) | ${f(r.drivers.steps.mean.total)} | ${f(r.drivers.steps.median.total)} |

Means and medians disagree: by the mean, caps and deferral carry most of the gap; by the median, the premium rule does. The premium rule spends less when the price is above its 7-day VWAP, so in a falling market it also defers, and its step is largely drift too. The guards (R3, R6) add about nothing to price; R1 and R2 can't be replayed from candles.

**Exploratory, not preregistered, and not evidence of skill: timing within the day.** Harbor's in-window fills compared with a TWAP that spends exactly the same dollars on the same days: Harbor cheaper in ${r.drivers.matched.harborAhead} of ${r.drivers.matched.pools}, median ${f(r.drivers.matched.medianBps)} bps. **The same comparison on price paths with every 5-minute return's sign flipped at random** (nothing to predict) gives medians of ${r.exploratoryDetrended.drivers.nullMatched.map((x: any) => f(x.medianBps)).join(", ")} bps over ${r.exploratoryDetrended.drivers.nullMatched.length} seeds, with Harbor "cheaper" in ${r.exploratoryDetrended.drivers.nullMatched.map((x: any) => `${x.harborAhead}/${x.pools}`).join(", ")}. The benchmark is handed Harbor's realized daily dollars, which already depend on the path, so it favours Harbor by construction. Harbor's real-data figure is no better than this null: **the backtest shows no timing skill.**

**Exploratory, not preregistered: the whole comparison with each pool's in-window trend removed** (tested pools): ${sum(r.exploratoryDetrended.summary)} (The same-dollars comparison on these paths: ${f(r.exploratoryDetrended.drivers.matchedMedianBps)} bps median, subject to the same built-in bias.) Steps (mean): caps and deferral ${f(r.exploratoryDetrended.drivers.steps.mean.capsAndDeferral)}, premium rule ${f(r.exploratoryDetrended.drivers.steps.mean.premiumRule)}, guards ${f(r.exploratoryDetrended.drivers.steps.mean.guards)}. Harbor's in-window fills there averaged ${f(r.exploratoryDetrended.drivers.medianC2InWindowVsVwapBps)} bps vs the window VWAP and its forced fills ${f(r.exploratoryDetrended.drivers.medianC2ForcedVsVwapBps)} bps (medians). Removing a fitted trend from a crash leaves a residual at the window end that the one-day forced completion absorbs, so treat this as inconclusive, not as "Harbor loses".

Execution cost against each fill's own arrival price (tested pools, median bps; includes Harbor's own displacement): one-shot ${f(r.drivers.medianIsBps.oneshot)}, TWAP ${f(r.drivers.medianIsBps.twap)}, Harbor ${f(r.drivers.medianIsBps.c2)}.

**At treasury scale the caps cost money.** At a fixed $10k/day: ${sum(r.fixedBudgets["$10000/day"])} The caps push most of that budget past the window, and the one-day forced completion then moves thin pools hard. A live desk would not force it: unspent budget beyond the carry cap stays in the treasury, and \`npm run mandate\` flags such a budget as not feasible before anyone signs.

- October (labelled in-sample; nothing was tuned): ${sum(r.october.summary)}
- November (out-of-sample): ${sum(r.november.summary)}
- Fixed $1k/day: ${sum(r.fixedBudgets["$1000/day"])}
- Fixed $10k/day: ${sum(r.fixedBudgets["$10000/day"])}

Average share of spend in reverted spikes: one-shot ${f(r.headline.summary.spikeShare.oneshot * 100, 2)}%, TWAP ${f(r.headline.summary.spikeShare.twap * 100, 2)}%, Harbor ${f(r.headline.summary.spikeShare.c2 * 100, 2)}%. On the tested pools, by step: sizing only ${f(r.drivers.testedSummary.spikeShareSteps.c0 * 100, 2)}%, with the premium rule ${f(r.drivers.testedSummary.spikeShareSteps.c1 * 100, 2)}%, with the guards ${f(r.drivers.testedSummary.spikeShareSteps.c2 * 100, 2)}% (TWAP ${f(r.drivers.testedSummary.spikeShare.twap * 100, 2)}%). The reduction comes from the premium rule, which refuses buys well above the 7-day VWAP, and a spike is a buy at 5% or more over the 24h VWAP, so this is the rule doing what it says rather than an independent outcome; the R3 spike guard adds about nothing. With each pool's trend removed the shares are Harbor ${f(r.exploratoryDetrended.summary.spikeShare.c2 * 100, 2)}% vs TWAP ${f(r.exploratoryDetrended.summary.spikeShare.twap * 100, 2)}%, so it isn't drift, but the premium rule's step costs ${f(r.exploratoryDetrended.drivers.steps.mean.premiumRule)} bps (mean) on those paths.

Realized participation (Harbor caps the expected and trailing volume, which it can't see ahead): on the tested pools, median over pools of the 95th-percentile slice / slot volume ${f(r.drivers.testedSummary.medianP95ParticipationHarbor * 100, 1)}%; ${f((r.drivers.testedSummary.slicesOver5pctHarbor / r.drivers.testedSummary.windowFills.c2) * 100, 1)}% of Harbor's in-window fills were above 5% of their slot's realized volume (TWAP ${f((r.drivers.testedSummary.slicesOver5pctTwap / r.drivers.testedSummary.windowFills.twap) * 100, 1)}%), and ${f((r.drivers.testedSummary.zeroVolumeFills.c2 / r.drivers.testedSummary.windowFills.c2) * 100, 1)}% landed in 5-minute slots with no other recorded volume (TWAP ${f((r.drivers.testedSummary.zeroVolumeFills.twap / r.drivers.testedSummary.windowFills.twap) * 100, 1)}%). The $1 minimum slice overrides the participation cap in thin pools.
Slices above 5% of their slot's realized volume, all ${r.headline.summary.pools} pools (counts): Harbor ${r.headline.summary.slicesOver5pctHarbor}, TWAP ${r.headline.summary.slicesOver5pctTwap}, one-shot ${r.headline.summary.slicesOver5pctOneshot}.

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
