// Backtest engine. Every strategy spends the same USDC on the same historical price path:
//   (a) one-shot: the whole day's budget in one swap at a fixed hour (reported averaged over all 24 hours)
//   (b) TWAP: B_d / 96 every 15 minutes, no skips
//   (c0) Harbor sizing only (participation, impact, catch-up; no premium, no guards)
//   (c1) c0 + premium (schedule multiplier and the PX cap)
//   (c2) c1 + every guard the data supports (R3 always; R1/R2 when the data is there)
// Harbor variants call the same decide() the live desk runs. Leftover budget at the end is spent
// by TWAP over the day after the window ("forced completion"), so deferring is never free.
import type { Mandate } from "../core/mandate.js";
import type { MarketView, RuleId } from "../core/guards.js";
import { decide, nextState, EMPTY_STATE, type DeskState } from "../core/decide.js";
import { rollLedger, type DayLedger } from "../core/sizing.js";
import { intradayProfile, adtv, median, type Candle } from "../core/stats.js";

export type StrategyId = "oneshot" | "twap" | "c0" | "c1" | "c2";

export interface PoolSeries {
  address: string;
  name: string;
  dex: string;
  band: string;
  dead: boolean;
  /** 5-minute USD candles, sorted, covering warm-up + window + one day after. */
  candles: Candle[];
  /** Today's effective CPMM quote depth in USD and today's price, for reserve reconstruction. */
  yNowUsd: number;
  priceNow: number;
  /** Collapsed pools only: depth floor = k x ADTV_28d(t) (turnover model, see the pre-registration). */
  turnoverK?: number;
}

export interface BtConfig {
  mandate: Mandate;
  windowStart: number;
  windowEnd: number;
  /** USD per day for this pool. */
  dailyBudget: number;
  candleSec: number;
  /** Data visible at decision time t has timestamps <= t - lag (indexing lag). */
  lagSec: number;
  /** Transient own-impact decay; Infinity = permanent, 0 = none. */
  tauSec: number;
  /** Scales reconstructed depth (sensitivity). */
  depthMult: number;
  fixedCostUsd: number;
  /** One-time token-account rent on the first buy. */
  ataRentUsd: number;
  /** Guards the data supports in this run (c2). */
  c2Rules: RuleId[];
}

export interface Fill {
  t: number;
  usd: number;
  tokens: number;
  mid: number;
  arrival: number;
  fill: number;
  impactBps: number;
  feeUsd: number;
  fixedUsd: number;
  slotVolume: number;
  forced: boolean;
  spike: boolean;
}

export interface SkipRec {
  t: number;
  usdWouldBe: number;
  price: number;
  rules: string[];
}

export interface RunResult {
  strategy: StrategyId;
  hour?: number;
  fills: Fill[];
  skips: SkipRec[];
  forcedUsd: number;
  forfeitedUsd: number;
  /** Dollars a strategy meant to spend but could not price (no candle at or before t). Must be 0. */
  droppedUsd: number;
}

/** Precomputed series over the candles so each slot costs O(1). */
export class Series {
  readonly c: Candle[];
  readonly idx = new Map<number, number>();
  private cumPV: Float64Array;
  private cumV: Float64Array;
  private cumC: Float64Array;
  constructor(
    candles: Candle[],
    readonly sec: number,
    /** Extend the series with flat zero-volume candles up to this time, so a pool that stops trading still has a price. */
    fillTo?: number,
  ) {
    // Forward-fill gaps so every candle slot exists (empty intervals carry the last close, zero volume).
    const out: Candle[] = [];
    for (let i = 0; i < candles.length; i++) {
      const x = candles[i];
      if (out.length) {
        const prev = out[out.length - 1];
        for (let t = prev.t + sec; t < x.t; t += sec) out.push({ t, o: prev.c, h: prev.c, l: prev.c, c: prev.c, v: 0 });
      }
      out.push(x);
    }
    if (fillTo !== undefined && out.length) {
      const last = out[out.length - 1];
      for (let t = last.t + sec; t < fillTo; t += sec) out.push({ t, o: last.c, h: last.c, l: last.c, c: last.c, v: 0 });
    }
    this.c = out;
    out.forEach((x, i) => this.idx.set(x.t, i));
    const n = out.length;
    this.cumPV = new Float64Array(n + 1);
    this.cumV = new Float64Array(n + 1);
    this.cumC = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) {
      const x = out[i];
      this.cumPV[i + 1] = this.cumPV[i] + ((x.h + x.l + x.c) / 3) * x.v;
      this.cumV[i + 1] = this.cumV[i] + x.v;
      this.cumC[i + 1] = this.cumC[i] + x.c;
    }
  }
  /** Index of the last candle that closed at or before t (or -1). */
  lastClosed(t: number): number {
    const start = Math.floor(t / this.sec) * this.sec - this.sec;
    for (let s = start; s >= start - 12 * this.sec; s -= this.sec) {
      const i = this.idx.get(s);
      if (i !== undefined && s + this.sec <= t) return i;
    }
    return -1;
  }
  /** Index of the candle containing t. */
  at(t: number): number {
    const i = this.idx.get(Math.floor(t / this.sec) * this.sec);
    return i ?? -1;
  }
  /** Over candles i in (a, b] (indices), VWAP / volume / mean close. */
  vwap(a: number, b: number): number | null {
    const v = this.cumV[b + 1] - this.cumV[a + 1];
    return v > 0 ? (this.cumPV[b + 1] - this.cumPV[a + 1]) / v : null;
  }
  vol(a: number, b: number): number {
    return this.cumV[b + 1] - this.cumV[a + 1];
  }
  meanClose(a: number, b: number): number | null {
    return b > a ? (this.cumC[b + 1] - this.cumC[a + 1]) / (b - a) : null;
  }
}

/** Mid price with depth reconstructed from today's L: y_t = y_now sqrt(P_t / P_now) (constant-L CPMM). */
export function depthAt(pool: PoolSeries, price: number, depthMult: number, adtvAtT = 0): number {
  const constL = pool.yNowUsd * Math.sqrt(price / pool.priceNow);
  const floor = pool.turnoverK ? pool.turnoverK * adtvAtT : 0;
  return Math.max(constL, floor) * depthMult;
}

/** ADTV_28d as of each UTC day start, from candles before that day. */
export function adtvByDay(s: Series): (t: number) => number {
  const cache = new Map<number, number>();
  return (t: number) => {
    const day = Math.floor(t / 86400);
    let v = cache.get(day);
    if (v === undefined) {
      const from = s.at(day * 86400 - 28 * 86400);
      const to = s.lastClosed(day * 86400);
      v = to >= 0 ? adtv(s.c.slice(Math.max(0, from), to + 1), s.sec, day * 86400, 28) : 0;
      cache.set(day, v);
    }
    return v;
  };
}

interface ExecState {
  displacement: { t: number; bps: number }[];
  firstBuy: boolean;
  adtvAt: (t: number) => number;
}

function execute(pool: PoolSeries, s: Series, cfg: BtConfig, st: ExecState, t: number, usd: number, forced: boolean): Fill | null {
  const i = s.at(t);
  if (i < 0 || usd <= 0) return null;
  const mid0 = s.c[i].o;
  if (!(mid0 > 0)) return null;
  // Own transient impact from earlier slices, decaying with tau.
  let disp = 0;
  for (const d of st.displacement) {
    const age = t - d.t;
    disp += cfg.tauSec === Infinity ? d.bps : cfg.tauSec <= 0 ? 0 : d.bps * Math.exp(-age / cfg.tauSec);
  }
  const mid = mid0 * (1 + disp / 1e4);
  const y = depthAt(pool, mid0, cfg.depthMult, st.adtvAt(t));
  const f = cfg.mandate.poolFeeBps / 1e4;
  const qn = usd * (1 - f);
  const avg = (mid * (1 + qn / y)) / (1 - f);
  const tokens = usd / avg;
  const fixed = cfg.fixedCostUsd + (st.firstBuy ? cfg.ataRentUsd : 0);
  st.firstBuy = false;
  // Post-trade mid moves by (1 + q'/y)^2 - 1.
  const postBps = ((1 + qn / y) ** 2 - 1) * 1e4;
  if (cfg.tauSec > 0) st.displacement.push({ t, bps: postBps });
  if (st.displacement.length > 400) st.displacement.splice(0, st.displacement.length - 400);
  const li = s.lastClosed(t - cfg.lagSec);
  const arrival = li >= 0 ? s.c[li].c : mid0;
  const slotEnd = s.at(t + 15 * 60 - 1);
  const slotVol = slotEnd >= i ? s.vol(i - 1, slotEnd) : s.c[i].v;
  return {
    t,
    usd,
    tokens: (tokens * (usd - fixed)) / usd, // fixed costs reduce what reaches the pool
    mid: mid0,
    arrival,
    fill: usd / ((tokens * (usd - fixed)) / usd),
    // Premium over the undisturbed mid before fees: the CPMM curve plus our own earlier slices' displacement.
    impactBps: ((mid * (1 + qn / y)) / mid0 - 1) * 1e4,
    feeUsd: usd * f,
    fixedUsd: fixed,
    slotVolume: slotVol,
    forced,
    spike: false,
  };
}

/** Builds the guard inputs available from candles at decision time t (data <= t - lag). */
export function candleView(s: Series, t: number, lagSec: number): MarketView | null {
  const li = s.lastClosed(t - lagSec);
  if (li < 0) return null;
  const per = Math.round(3600 / s.sec);
  const price = s.c[li].c;
  const i1h = li - per;
  const iTw = li - Math.round(1800 / s.sec);
  const i7d = li - 7 * 24 * per;
  return {
    asOf: t,
    price,
    newestCandleClose: s.c[li].t + s.sec,
    snapshotAt: t,
    tradesPerHour: null,
    liquidity: { method: "none", netRemovalFrac: null, maxSingleRemoveFrac: null, windowMinutes: null },
    wash: null,
    washCoverageMinutes: null,
    volume1h: i1h >= 0 ? s.vol(i1h, li) : null,
    medianHourlyVolume7d: null,
    traders1h: null,
    tradersBaselinePerHour: null,
    price1hAgo: i1h >= 0 ? s.c[i1h].c : null,
    twap30m: iTw >= 0 ? s.meanClose(iTw, li) : null,
    vwap7d: i7d >= 0 ? s.vwap(i7d, li) : null,
    safety: { mintAuthority: "no", freezeAuthority: "no", isHoneypot: "no" },
  };
}

const SLOT = 900;
const DAY = 86400;

export function runStrategy(pool: PoolSeries, cfg: BtConfig, strategy: StrategyId, hour = 14): RunResult {
  // Forced completion runs through the day after the window; a pool that died keeps its last price there.
  const s = new Series(pool.candles, cfg.candleSec, cfg.windowEnd + 2 * DAY);
  const st0: ExecState = { displacement: [], firstBuy: true, adtvAt: adtvByDay(s) };
  let dropped = 0;
  const run = (t: number, usd: number, forced: boolean): Fill | null => {
    const f = execute(pool, s, cfg, st0, t, usd, forced);
    if (!f && usd > 0) dropped += usd;
    return f;
  };
  const fills: Fill[] = [];
  const skips: SkipRec[] = [];
  const days = Math.round((cfg.windowEnd - cfg.windowStart) / DAY);
  const total = cfg.dailyBudget * days;
  const nSlots = 1440 / cfg.mandate.slotMinutes;
  const m: Mandate = { ...cfg.mandate, dailyBudgetUsd: cfg.dailyBudget, hardCapUsd: (1 + cfg.mandate.carryCap) * cfg.dailyBudget };

  if (strategy === "oneshot") {
    for (let d = 0; d < days; d++) {
      const f = run(cfg.windowStart + d * DAY + hour * 3600, cfg.dailyBudget, false);
      if (f) fills.push(f);
    }
  } else if (strategy === "twap") {
    for (let t = cfg.windowStart; t < cfg.windowEnd; t += SLOT) {
      const f = run(t, cfg.dailyBudget / nSlots, false);
      if (f) fills.push(f);
    }
  } else {
    const allRules: RuleId[] = ["R0", "R1", "R2", "R3", "PX", "R5", "R6"];
    const enabled: RuleId[] = strategy === "c0" ? [] : strategy === "c1" ? ["PX"] : ["PX", ...cfg.c2Rules];
    const disabled = allRules.filter((r) => !enabled.includes(r));
    let ledger: DayLedger | null = null;
    let state: DeskState = EMPTY_STATE;
    let forfeited = 0;
    let profile: number[] = new Array(nSlots).fill(1 / nSlots);
    let adtv28 = 0;
    let curDay = -1;
    for (let t = cfg.windowStart; t < cfg.windowEnd; t += SLOT) {
      const day = Math.floor(t / DAY);
      if (day !== curDay) {
        curDay = day;
        // Daily recompute of the 14-day profile and ADTV_28d from data before today.
        const from = s.at(day * DAY - 28 * DAY);
        const to = s.lastClosed(day * DAY);
        const hist = s.c.slice(Math.max(0, from), to + 1);
        profile = intradayProfile(hist, s.sec, cfg.mandate.slotMinutes, day * DAY, 14);
        adtv28 = adtv(hist, s.sec, day * DAY, 28);
        if (ledger && ledger.day < day) {
          const unspent = Math.max(0, m.dailyBudgetUsd + ledger.carryIn - ledger.spent);
          forfeited += unspent - Math.min(unspent, m.carryCap * m.dailyBudgetUsd);
        }
        ledger = rollLedger(m, ledger, day, 0);
      }
      const view = candleView(s, t, cfg.lagSec);
      if (!view) continue;
      const li = s.lastClosed(t - cfg.lagSec);
      const per = Math.round(3600 / s.sec);
      const vol1h = li - per >= 0 ? s.vol(li - per, li) : 0;
      const yEff = depthAt(pool, view.price!, cfg.depthMult, st0.adtvAt(t));
      const d = decide({
        mandate: m,
        t,
        view,
        market: { profile, adtv28, volumeTrailSlot: (vol1h * cfg.mandate.slotMinutes) / 60, yEff },
        ledger: ledger!,
        onchain: { exists: true, remainingUsd: Math.max(0, m.hardCapUsd - ledger!.spent) },
        state,
        opts: { disabled, premiumSizing: strategy !== "c0", skipHash: true },
      });
      state = nextState(state, d);
      if (d.action === "BUY" && d.sizing) {
        const f = run(t, d.sizing.size, false);
        if (f) {
          fills.push(f);
          ledger = { ...ledger!, spent: ledger!.spent + f.usd };
        }
      } else if (d.action === "SKIP" && d.sizing && d.sizing.raw > 0) {
        skips.push({ t, usdWouldBe: Math.max(d.sizing.raw, 0), price: view.price!, rules: d.rules.filter((r) => r.status === "SKIP" || r.status === "CANT_CHECK").map((r) => r.rule) });
      }
    }
    const spent = fills.reduce((a, f) => a + f.usd, 0);
    const left = total - spent;
    if (left > 1e-6) {
      for (let k = 0; k < nSlots; k++) {
        const f = run(cfg.windowEnd + k * SLOT, left / nSlots, true);
        if (f) fills.push(f);
      }
    }
    markSpikes(s, fills);
    return { strategy, fills, skips, forcedUsd: Math.max(0, left), forfeitedUsd: forfeited, droppedUsd: dropped };
  }
  markSpikes(s, fills);
  return { strategy, hour: strategy === "oneshot" ? hour : undefined, fills, skips, forcedUsd: 0, forfeitedUsd: 0, droppedUsd: dropped };
}

/** A buy is in a "reverted spike" when P >= 1.05 x VWAP_24h and the low over the next 24 h is <= 0.95 P. */
function markSpikes(s: Series, fills: Fill[]) {
  const per = Math.round(86400 / s.sec);
  for (const f of fills) {
    const i = s.at(f.t);
    if (i < 0) continue;
    const v24 = s.vwap(Math.max(-1, i - per - 1), i - 1);
    if (!v24 || f.mid < 1.05 * v24) continue;
    let lo = Infinity;
    for (let j = i; j < Math.min(s.c.length, i + per); j++) lo = Math.min(lo, s.c[j].l);
    f.spike = lo <= 0.95 * f.mid;
  }
}

// ---------- metrics ----------

export interface Metrics {
  usd: number;
  tokens: number;
  tokensPer1k: number;
  avgPrice: number;
  /** Average price paid vs the window's VWAP, bps (positive = paid more). */
  vsVwapBps: number;
  /** Modeled cost: impact + fee + fixed, bps of spend. */
  costBps: number;
  isMeanBps: number;
  isP95Bps: number;
  spikeShare: number;
  spikeExcessBps: number;
  /** Largest slice / realized slot volume among slots that traded at all; fills into slots with no other volume are counted apart. */
  maxParticipation: number;
  fillsIntoZeroVolume: number;
  windowFills: number;
  p95Participation: number;
  slicesOver5pct: number;
  slices: number;
  forcedUsd: number;
  /** Average price vs the window VWAP (bps) of the fills inside the window, and of the forced-completion fills. */
  inWindowVsVwapBps: number | null;
  forcedVsVwapBps: number | null;
}

export function windowVwap(pool: PoolSeries, cfg: BtConfig): number {
  const s = new Series(pool.candles, cfg.candleSec, cfg.windowEnd + 2 * DAY);
  const a = s.at(cfg.windowStart) - 1;
  const b = s.at(cfg.windowEnd + DAY - 1);
  return s.vwap(a, b < 0 ? s.c.length - 1 : b) ?? NaN;
}

const pctile = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
};

export function metrics(r: RunResult, vwapWindow: number): Metrics {
  const usd = r.fills.reduce((a, f) => a + f.usd, 0);
  const tokens = r.fills.reduce((a, f) => a + f.tokens, 0);
  const avg = usd / tokens;
  const cost = r.fills.reduce((a, f) => a + f.usd * f.impactBps / 1e4 + f.feeUsd + f.fixedUsd, 0);
  const isList = r.fills.map((f) => (f.fill / f.arrival - 1) * 1e4);
  const isMean = usd > 0 ? r.fills.reduce((a, f, i) => a + isList[i] * f.usd, 0) / usd : 0;
  const spikeUsd = r.fills.filter((f) => f.spike).reduce((a, f) => a + f.usd, 0);
  const spikeTok = r.fills.filter((f) => f.spike).reduce((a, f) => a + f.tokens, 0);
  const part = r.fills.filter((f) => !f.forced).map((f) => (f.slotVolume > 0 ? f.usd / f.slotVolume : Infinity));
  return {
    usd,
    tokens,
    tokensPer1k: (tokens / usd) * 1000,
    avgPrice: avg,
    vsVwapBps: (avg / vwapWindow - 1) * 1e4,
    costBps: usd > 0 ? (cost / usd) * 1e4 : 0,
    isMeanBps: isMean,
    isP95Bps: pctile(isList, 0.95),
    spikeShare: usd > 0 ? spikeUsd / usd : 0,
    spikeExcessBps: spikeTok > 0 ? (spikeUsd / spikeTok / vwapWindow - 1) * 1e4 : 0,
    maxParticipation: part.some(Number.isFinite) ? Math.max(...part.filter(Number.isFinite)) : 0,
    fillsIntoZeroVolume: part.filter((x) => !Number.isFinite(x)).length,
    windowFills: part.length,
    p95Participation: part.some(Number.isFinite) ? pctile(part.filter(Number.isFinite), 0.95) : 0,
    slicesOver5pct: part.filter((x) => x > 0.05).length,
    slices: r.fills.length,
    forcedUsd: r.forcedUsd,
    inWindowVsVwapBps: vsV(r.fills.filter((f) => !f.forced), vwapWindow),
    forcedVsVwapBps: vsV(r.fills.filter((f) => f.forced), vwapWindow),
  };
}

function vsV(fs: Fill[], vwapWindow: number): number | null {
  const u = fs.reduce((a, f) => a + f.usd, 0);
  const k = fs.reduce((a, f) => a + f.tokens, 0);
  return u > 0 && k > 0 ? (u / k / vwapWindow - 1) * 1e4 : null;
}

/** Per-UTC-day spend and tokens, for the day-block bootstrap. */
export function perDay(r: RunResult): Map<number, { usd: number; tokens: number }> {
  const m = new Map<number, { usd: number; tokens: number }>();
  for (const f of r.fills) {
    const d = Math.floor(f.t / DAY);
    const x = m.get(d) ?? { usd: 0, tokens: 0 };
    x.usd += f.usd;
    x.tokens += f.tokens;
    m.set(d, x);
  }
  return m;
}

/** Seeded PRNG (mulberry32) so the bootstrap is reproducible. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Day-block bootstrap of the price difference between two strategies:
 * diff = (avgPrice_A / avgPrice_B - 1) in bps, negative = A paid less. Returns the point estimate and a 95% CI.
 */
export interface Diff {
  diffBps: number;
  lo: number;
  hi: number;
  /** False when over 5% of resamples had no spend from one side (e.g. all of it on one forced day): no CI then. */
  estimable: boolean;
}

export function bootstrapDiff(a: RunResult, b: RunResult, seed: number, n = 1000): Diff {
  const da = perDay(a);
  const db = perDay(b);
  const days = [...new Set([...da.keys(), ...db.keys()])].sort((x, y) => x - y);
  const price = (map: Map<number, { usd: number; tokens: number }>, ds: number[]) => {
    let u = 0;
    let k = 0;
    for (const d of ds) {
      const x = map.get(d);
      if (x) {
        u += x.usd;
        k += x.tokens;
      }
    }
    return k > 0 ? u / k : NaN;
  };
  const point = (price(da, days) / price(db, days) - 1) * 1e4;
  const r = rng(seed);
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const ds = days.map(() => days[Math.floor(r() * days.length)]);
    const v = (price(da, ds) / price(db, ds) - 1) * 1e4;
    if (Number.isFinite(v)) out.push(v);
  }
  const estimable = out.length >= 0.95 * n;
  return { diffBps: point, lo: estimable ? pctile(out, 0.025) : NaN, hi: estimable ? pctile(out, 0.975) : NaN, estimable };
}

/**
 * Exploratory benchmark: a TWAP that spends exactly Harbor's in-window dollars of each day, evenly over that
 * day's slots. Comparing Harbor's in-window fills with it isolates timing inside the day (premium rule and
 * guards) from deferral across days and from forced completion.
 */
export function matchedTwap(pool: PoolSeries, cfg: BtConfig, harbor: RunResult): RunResult {
  const s = new Series(pool.candles, cfg.candleSec, cfg.windowEnd + 2 * DAY);
  const st: ExecState = { displacement: [], firstBuy: true, adtvAt: adtvByDay(s) };
  const perDayUsd = new Map<number, number>();
  for (const f of harbor.fills) if (!f.forced) perDayUsd.set(Math.floor(f.t / DAY), (perDayUsd.get(Math.floor(f.t / DAY)) ?? 0) + f.usd);
  const fills: Fill[] = [];
  let dropped = 0;
  const nSlots = DAY / SLOT;
  for (const [day, usd] of [...perDayUsd.entries()].sort((a, b) => a[0] - b[0]))
    for (let k = 0; k < nSlots; k++) {
      const f = execute(pool, s, cfg, st, day * DAY + k * SLOT, usd / nSlots, false);
      if (f) fills.push(f);
      else dropped += usd / nSlots;
    }
  markSpikes(s, fills);
  return { strategy: "twap", fills, skips: [], forcedUsd: 0, forfeitedUsd: 0, droppedUsd: dropped };
}

/** Harbor's run restricted to its in-window fills. */
export function inWindowOnly(r: RunResult): RunResult {
  return { ...r, fills: r.fills.filter((f) => !f.forced), forcedUsd: 0 };
}

/** Skip efficacy: did each refusal save money vs where the deferred dollars were eventually spent? */
export function skipEfficacy(r: RunResult): { skips: number; saved: number; cost: number; savedShare: number; usdWeightedBps: number } {
  const buys = r.fills.filter((f) => f.usd > 0).sort((a, b) => a.t - b.t);
  let saved = 0;
  let cost = 0;
  let wsum = 0;
  let w = 0;
  for (const sk of r.skips) {
    // The next 24h of Harbor buying after the skip (including forced completion if that's where it went).
    // Compared mid to mid (USD-weighted): the later fills' fee, impact and fixed cost would have been paid
    // at the skip too, so they must not count as a cost of skipping.
    const later = buys.filter((f) => f.t > sk.t && f.t <= sk.t + DAY);
    const u = later.reduce((a, f) => a + f.usd, 0);
    if (!(u > 0)) continue;
    const pLater = later.reduce((a, f) => a + f.mid * f.usd, 0) / u;
    const bps = (sk.price / pLater - 1) * 1e4; // positive = the skipped price was higher, so skipping saved
    if (bps > 0) saved++;
    else cost++;
    wsum += bps * sk.usdWouldBe;
    w += sk.usdWouldBe;
  }
  const n = saved + cost;
  return { skips: r.skips.length, saved, cost, savedShare: n ? saved / n : 0, usdWeightedBps: w > 0 ? wsum / w : 0 };
}

export { median };
