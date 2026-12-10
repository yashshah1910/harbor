// Runs every pre-registered strategy on every pool and builds results.json + RESULTS.md rows.
import type { Mandate } from "../core/mandate.js";
import type { RuleId } from "../core/guards.js";
import { median } from "../core/stats.js";
import { bootstrapDiff, inWindowOnly, matchedTwap, metrics, runStrategy, skipEfficacy, windowVwap, type BtConfig, type Diff, type Metrics, type PoolSeries, type RunResult } from "./engine.js";

export interface PoolResult {
  address: string;
  name: string;
  dex: string;
  band: string;
  dead: boolean;
  dailyBudget: number;
  reserveUsdToday: number;
  preWindowMedianDailyVolume: number;
  windowVwap: number;
  oneshot: Metrics & { hourSpreadBps: [number, number] };
  twap: Metrics;
  c0: Metrics;
  c1: Metrics;
  c2: Metrics;
  c2VsTwap: Diff;
  c2VsOneshot: Diff;
  /** Share of Harbor's budget spent inside the window. A pool where Harbor bought nothing there did not test its rules. */
  inWindowShare: number;
  tested: boolean;
  /** Exploratory: Harbor's in-window fills vs a TWAP spending the same dollars each day (timing within the day only). */
  matched: Diff | null;
  skipEfficacy: ReturnType<typeof skipEfficacy>;
  skipsByRule: Record<string, number>;
  winner: "harbor" | "twap" | "oneshot";
  reason: string;
}

const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** One-shot averaged over the 24 hours: pooled fills of all 24 runs, each scaled to 1/24 of the budget. */
function oneshotAll(pool: PoolSeries, cfg: BtConfig): { pooled: RunResult; perHour: RunResult[] } {
  const perHour = Array.from({ length: 24 }, (_, h) => runStrategy(pool, cfg, "oneshot", h));
  const fills = perHour.flatMap((r) => r.fills.map((f) => ({ ...f, usd: f.usd / 24, tokens: f.tokens / 24, feeUsd: f.feeUsd / 24, fixedUsd: f.fixedUsd / 24 })));
  const droppedUsd = perHour.reduce((a, r) => a + r.droppedUsd, 0) / 24;
  return { pooled: { strategy: "oneshot", fills, skips: [], forcedUsd: 0, forfeitedUsd: 0, droppedUsd }, perHour };
}

export function reasonFor(r: Omit<PoolResult, "winner" | "reason">): { winner: PoolResult["winner"]; reason: string } {
  const prices = { harbor: r.c2.avgPrice, twap: r.twap.avgPrice, oneshot: r.oneshot.avgPrice };
  const winner = (Object.entries(prices).sort((a, b) => a[1] - b[1])[0][0]) as PoolResult["winner"];
  const d = r.c2VsTwap.diffBps;
  const ciCrossesZero = r.c2VsTwap.lo <= 0 && r.c2VsTwap.hi >= 0;
  const forcedShare = r.c2.forcedUsd / r.c2.usd;
  const parts: string[] = [];
  if (!r.tested) {
    // Nothing Harbor decided was ever filled: its whole budget is the forced completion after the window.
    parts.push("not a test of Harbor's rules: its caps never let a slice through, so 100% of the budget was bought in the day after the window");
    return { winner, reason: parts.join("; ") };
  }
  if (forcedShare > 0.5) parts.push(`${(forcedShare * 100).toFixed(0)}% of Harbor's budget was bought after the window (forced completion), so the price gap is mostly when, not how`);
  if (winner === "harbor") {
    if (r.oneshot.costBps - r.c2.costBps > 25) parts.push(`one-shot paid ${(r.oneshot.costBps - r.c2.costBps).toFixed(0)} bps more in modeled impact`);
    if (r.twap.spikeShare - r.c2.spikeShare > 0.005) parts.push(`TWAP spent ${(r.twap.spikeShare * 100).toFixed(1)}% in reverted spikes vs Harbor ${(r.c2.spikeShare * 100).toFixed(1)}%`);
    if (r.c1.avgPrice < r.c0.avgPrice) parts.push("the premium rule deferred spending into lower prices (in a falling market this is largely drift)");
    if (!parts.length) parts.push("lower average price, mostly from spending later");
  } else {
    if (r.c2.costBps < 40 && Math.abs(d) < 30) parts.push("deep pool: impact ≈ 0, so pacing adds little");
    if (r.skipEfficacy.usdWeightedBps < 0) parts.push(`Harbor's skipped dollars were spent later at a higher market price (${r.skipEfficacy.usdWeightedBps.toFixed(0)} bps $-weighted)`);
    if (forcedShare > 0.05 && forcedShare <= 0.5) parts.push(`${(forcedShare * 100).toFixed(0)}% of the budget went to forced completion after the window`);
    if (r.c1.avgPrice > r.c0.avgPrice) parts.push("the premium rule deferred buying into a rising market");
    if (!parts.length) parts.push("price drifted up while Harbor waited");
  }
  if (!r.c2VsTwap.estimable) parts.push("no confidence interval (Harbor's spend sits on too few days)");
  else if (ciCrossesZero) parts.push("difference vs TWAP not significant (CI crosses 0)");
  return { winner, reason: parts.join("; ") };
}

export function runPool(pool: PoolSeries, cfg: BtConfig, seed: number): PoolResult {
  const v = windowVwap(pool, cfg);
  const os = oneshotAll(pool, cfg);
  const tw = runStrategy(pool, cfg, "twap");
  const c0 = runStrategy(pool, cfg, "c0");
  const c1 = runStrategy(pool, cfg, "c1");
  const c2 = runStrategy(pool, cfg, "c2");
  // Every strategy must spend its whole budget; a dollar that could not be priced would bias the comparison.
  for (const r of [os.pooled, tw, c0, c1, c2])
    if (r.droppedUsd > 0.01) throw new Error(`${pool.name}: ${r.strategy} could not price ${r.droppedUsd.toFixed(2)} USD of slices`);
  const hourPrices = os.perHour.map((r) => metrics(r, v).vsVwapBps);
  const inWindowUsd = c2.fills.filter((f) => !f.forced).reduce((a, f) => a + f.usd, 0);
  const inWindowShare = inWindowUsd / c2.fills.reduce((a, f) => a + f.usd, 0);
  const tested = inWindowUsd > 0;
  const matched = tested ? bootstrapDiff(inWindowOnly(c2), matchedTwap(pool, cfg, c2), seed) : null;
  const skipsByRule: Record<string, number> = {};
  for (const s of c2.skips) for (const r of s.rules) skipsByRule[r] = (skipsByRule[r] ?? 0) + 1;
  const base = {
    address: pool.address,
    name: pool.name,
    dex: pool.dex,
    band: pool.band,
    dead: pool.dead,
    dailyBudget: cfg.dailyBudget,
    reserveUsdToday: pool.yNowUsd * 2,
    preWindowMedianDailyVolume: 0,
    windowVwap: v,
    oneshot: { ...metrics(os.pooled, v), hourSpreadBps: [Math.min(...hourPrices), Math.max(...hourPrices)] as [number, number] },
    twap: metrics(tw, v),
    c0: metrics(c0, v),
    c1: metrics(c1, v),
    c2: metrics(c2, v),
    c2VsTwap: bootstrapDiff(c2, tw, seed),
    c2VsOneshot: bootstrapDiff(c2, os.pooled, seed),
    inWindowShare,
    tested,
    matched,
    skipEfficacy: skipEfficacy(c2),
    skipsByRule,
  };
  return { ...base, ...reasonFor(base) };
}

export interface Summary {
  pools: number;
  harborAheadOfTwap: number;
  harborAheadOfOneshot: number;
  medianC2VsTwapBps: number;
  medianC2VsOneshotBps: number;
  significantlyBetterThanTwap: number;
  significantlyWorseThanTwap: number;
  notEstimable: number;
  maxParticipationHarbor: number;
  slicesOver5pctHarbor: number;
  slicesOver5pctTwap: number;
  slicesOver5pctOneshot: number;
  spikeShare: { oneshot: number; twap: number; c2: number };
  /** Harbor's spike share after each ablation step: sizing only (c0), + premium rule (c1), + guards (c2). */
  spikeShareSteps: { c0: number; c1: number; c2: number };
  /** Median over pools of the 95th-percentile realized participation (slice / slot volume, slots with volume). */
  medianP95ParticipationHarbor: number;
  /** Fills into slots with no other recorded volume (participation undefined). */
  zeroVolumeFills: { c2: number; twap: number };
  /** In-window (non-forced) fills, the base for the counts above. */
  windowFills: { c2: number; twap: number };
}

export function summarize(rs: PoolResult[]): Summary {
  return {
    pools: rs.length,
    harborAheadOfTwap: rs.filter((r) => r.c2VsTwap.diffBps < 0).length,
    harborAheadOfOneshot: rs.filter((r) => r.c2VsOneshot.diffBps < 0).length,
    medianC2VsTwapBps: median(rs.map((r) => r.c2VsTwap.diffBps)),
    medianC2VsOneshotBps: median(rs.map((r) => r.c2VsOneshot.diffBps)),
    significantlyBetterThanTwap: rs.filter((r) => r.c2VsTwap.estimable && r.c2VsTwap.hi < 0).length,
    significantlyWorseThanTwap: rs.filter((r) => r.c2VsTwap.estimable && r.c2VsTwap.lo > 0).length,
    notEstimable: rs.filter((r) => !r.c2VsTwap.estimable).length,
    maxParticipationHarbor: Math.max(...rs.map((r) => r.c2.maxParticipation)),
    slicesOver5pctHarbor: rs.reduce((a, r) => a + r.c2.slicesOver5pct, 0),
    slicesOver5pctTwap: rs.reduce((a, r) => a + r.twap.slicesOver5pct, 0),
    slicesOver5pctOneshot: rs.reduce((a, r) => a + r.oneshot.slicesOver5pct, 0),
    spikeShare: { oneshot: avg(rs.map((r) => r.oneshot.spikeShare)), twap: avg(rs.map((r) => r.twap.spikeShare)), c2: avg(rs.map((r) => r.c2.spikeShare)) },
    spikeShareSteps: { c0: avg(rs.map((r) => r.c0.spikeShare)), c1: avg(rs.map((r) => r.c1.spikeShare)), c2: avg(rs.map((r) => r.c2.spikeShare)) },
    medianP95ParticipationHarbor: median(rs.map((r) => r.c2.p95Participation)),
    zeroVolumeFills: { c2: rs.reduce((a, r) => a + r.c2.fillsIntoZeroVolume, 0), twap: rs.reduce((a, r) => a + r.twap.fillsIntoZeroVolume, 0) },
    windowFills: { c2: rs.reduce((a, r) => a + r.c2.windowFills, 0), twap: rs.reduce((a, r) => a + r.twap.windowFills, 0) },
  };
}

export function btConfig(m: Mandate, plan: any, over: Partial<BtConfig>): BtConfig {
  return {
    mandate: m,
    windowStart: Date.parse(plan.windowStart) / 1000,
    windowEnd: Date.parse(plan.windowEnd) / 1000,
    dailyBudget: 1000,
    candleSec: plan.candleSeconds,
    lagSec: plan.lagSeconds,
    tauSec: plan.tauSeconds,
    depthMult: 1,
    fixedCostUsd: plan.fixedCostUsd,
    ataRentUsd: plan.ataRentUsd,
    c2Rules: ["R3", "R6"] as RuleId[],
    ...over,
  };
}
