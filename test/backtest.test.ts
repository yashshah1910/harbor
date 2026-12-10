import { describe, expect, it } from "vitest";
import { bootstrapDiff, matchedTwap, metrics, runStrategy, skipEfficacy, windowVwap, Series, candleView, depthAt, type BtConfig, type PoolSeries } from "../src/backtest/engine.js";
import { demoMandate } from "../src/core/mandate.js";
import { rng } from "../src/backtest/engine.js";
import type { Candle } from "../src/core/stats.js";
import { activeWarmupDays, bandOrders, selectUniverse } from "../src/backtest/universe.js";

const DAY = 86400;
const W0 = 1_790_812_800; // 2026-10-01
function synth(days: number, opts: { vol: number; spikeDay?: number; seed?: number }): Candle[] {
  const r = rng(opts.seed ?? 1);
  const out: Candle[] = [];
  let p = 1;
  const start = W0 - 28 * DAY;
  for (let t = start; t < W0 + (days + 1) * DAY; t += 300) {
    const o = p;
    p *= Math.exp((r() - 0.5) * 0.004);
    if (opts.spikeDay !== undefined && t === W0 + opts.spikeDay * DAY + 12 * 3600) p *= 1.12; // spike...
    if (opts.spikeDay !== undefined && t === W0 + opts.spikeDay * DAY + 16 * 3600) p /= 1.12; // ...that reverts
    out.push({ t, o, h: Math.max(o, p), l: Math.min(o, p), c: p, v: opts.vol / 288 });
  }
  return out;
}

const m = demoMandate();
const cfg = (over: Partial<BtConfig> = {}): BtConfig => ({
  mandate: m, windowStart: W0, windowEnd: W0 + 10 * DAY, dailyBudget: 500, candleSec: 300, lagSec: 60,
  tauSec: 1800, depthMult: 1, fixedCostUsd: 0.0006, ataRentUsd: 0.12, c2Rules: ["R3", "R6"], ...over,
});
const thin: PoolSeries = { address: "thin", name: "THIN / SOL", dex: "pumpswap", band: "x", dead: false, candles: synth(10, { vol: 100_000, spikeDay: 3 }), yNowUsd: 50_000, priceNow: 1 };

describe("backtest engine", () => {
  it("every strategy spends the same total (forced completion included)", () => {
    for (const s of ["oneshot", "twap", "c0", "c1", "c2"] as const) {
      const r = runStrategy(thin, cfg(), s, 14);
      const usd = r.fills.reduce((a, f) => a + f.usd, 0);
      expect(usd).toBeCloseTo(5000, 4);
    }
  });
  it("a pool that stops trading mid-window still prices every slice at its last close (nothing dropped)", () => {
    const stopped: PoolSeries = { ...thin, address: "stopped", candles: thin.candles.filter((c) => c.t < W0 + 4 * DAY) };
    for (const s of ["oneshot", "twap", "c0", "c1", "c2"] as const) {
      const r = runStrategy(stopped, cfg(), s, 14);
      expect(r.droppedUsd).toBe(0);
      expect(r.fills.reduce((a, f) => a + f.usd, 0)).toBeCloseTo(5000, 4);
    }
  });
  it("the matched TWAP spends exactly Harbor's in-window dollars on the same days", () => {
    const c2 = runStrategy(thin, cfg(), "c2");
    const mt = matchedTwap(thin, cfg(), c2);
    const day = (t: number) => Math.floor(t / DAY);
    const byDay = (fs: { t: number; usd: number; forced: boolean }[]) => {
      const m = new Map<number, number>();
      for (const f of fs) if (!f.forced) m.set(day(f.t), (m.get(day(f.t)) ?? 0) + f.usd);
      return m;
    };
    const a = byDay(c2.fills);
    const b = byDay(mt.fills);
    expect([...b.keys()].sort()).toEqual([...a.keys()].sort());
    for (const [d, u] of a) expect(b.get(d)).toBeCloseTo(u, 6);
  });
  it("a comparison where one side spends on a single day has no confidence interval", () => {
    const tw = runStrategy(thin, cfg(), "twap");
    const oneDay = { ...tw, fills: tw.fills.filter((f) => f.t < W0 + DAY) };
    const d = bootstrapDiff(oneDay, tw, 1);
    expect(d.estimable).toBe(false);
    expect(Number.isNaN(d.lo)).toBe(true);
    expect(bootstrapDiff(tw, runStrategy(thin, cfg(), "c0"), 1).estimable).toBe(true);
  });
  it("in a thin pool one-shot pays far more impact than TWAP; Harbor's slices stay within 5% of slot volume", () => {
    const v = windowVwap(thin, cfg());
    const one = metrics(runStrategy(thin, cfg(), "oneshot", 14), v);
    const tw = metrics(runStrategy(thin, cfg(), "twap"), v);
    const c2r = runStrategy(thin, cfg(), "c2");
    const c2 = metrics(c2r, v);
    expect(one.costBps).toBeGreaterThan(tw.costBps + 50);
    for (const f of c2r.fills.filter((f) => !f.forced)) expect(f.usd).toBeLessThanOrEqual(0.05 * (thin.candles[0].v * 3) * 1.0001 + 1e-9);
    expect(c2.usd).toBeCloseTo(5000, 4);
  });
  it("c1/c2 never buy at or above pi_max over the 7-day VWAP at decision time", () => {
    const s = new Series(thin.candles, 300);
    for (const strat of ["c1", "c2"] as const) {
      for (const f of runStrategy(thin, cfg(), strat).fills.filter((f) => !f.forced)) {
        const v = candleView(s, f.t, 60)!;
        expect(v.price! / v.vwap7d! - 1).toBeLessThan(0.04);
      }
    }
  });
  it("c2 refuses inside the spike and records the skips; c0 buys through it", () => {
    const c2 = runStrategy(thin, cfg(), "c2");
    const spikeT = W0 + 3 * DAY + 12 * 3600;
    expect(c2.skips.some((k) => k.t > spikeT && k.t < spikeT + 2 * 3600 && k.rules.includes("R3"))).toBe(true);
    const c0 = runStrategy(thin, cfg(), "c0");
    expect(c0.fills.some((f) => f.t > spikeT + 600 && f.t < spikeT + 4 * 3600)).toBe(true);
    const eff = skipEfficacy(c2);
    expect(eff.saved + eff.cost).toBeGreaterThan(0);
  });
  it("bootstrap CI brackets the point estimate and is reproducible", () => {
    const a = runStrategy(thin, cfg(), "c2");
    const b = runStrategy(thin, cfg(), "twap");
    const x = bootstrapDiff(a, b, 7);
    const y = bootstrapDiff(a, b, 7);
    expect(x).toEqual(y);
    expect(x.lo).toBeLessThanOrEqual(x.diffBps + 1e-9);
    expect(x.hi).toBeGreaterThanOrEqual(x.diffBps - 1e-9);
  });
  it("depth: constant-L scales with sqrt(price); a collapsed pool's turnover floor applies", () => {
    expect(depthAt(thin, 4, 1)).toBeCloseTo(100_000);
    expect(depthAt({ ...thin, yNowUsd: 10, turnoverK: 2 }, 1, 1, 50_000)).toBe(100_000);
  });
});

describe("amendment 4: the draw skips pools that were not trading at the window start", () => {
  it("counts days with volume inside the 28-day warm-up only", () => {
    const W0 = 1_790_000_000 - (1_790_000_000 % 86400);
    const c = (day: number, v = 10) => ({ t: W0 + day * 86400 + 600, v });
    expect(activeWarmupDays([c(-1), c(-1), c(-2), c(-28), c(-29), c(0), c(-3, 0)], W0, 28)).toBe(3);
  });
  it("keeps forced pools first and orders the rest by hash", () => {
    const plan = { seed: "s", createdBefore: "2026-09-03", dexes: ["pumpswap"], listingSorts: [], listingPages: 0, quoteMints: ["Q"], excludedBaseMints: [], bands: [{ name: "b", min: 0, max: null, count: 2, forced: ["F"] }] };
    const cand = (address: string) => ({ address, name: address, dex: "pumpswap", baseMint: "B" + address, quoteMint: "Q", createdAt: "2026-01-01", reserveUsd: 1, volume24h: 0, source: "x" });
    const [o] = bandOrders([cand("A"), cand("F"), cand("C"), cand("D")], plan);
    expect(o.order[0].address).toBe("F");
    expect(o.order.length).toBe(4);
    expect(selectUniverse([cand("A"), cand("F"), cand("C"), cand("D")], plan).map((x) => x.address)).toEqual(o.order.slice(0, 2).map((x) => x.address));
  });
});
