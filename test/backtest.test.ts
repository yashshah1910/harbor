import { describe, expect, it } from "vitest";
import { bootstrapDiff, metrics, runStrategy, skipEfficacy, windowVwap, Series, candleView, depthAt, type BtConfig, type PoolSeries } from "../src/backtest/engine.js";
import { demoMandate } from "../src/core/mandate.js";
import { rng } from "../src/backtest/engine.js";
import type { Candle } from "../src/core/stats.js";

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
