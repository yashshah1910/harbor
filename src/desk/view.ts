// Turns raw CoinGecko data into the numbers the guards and the sizer need.
// fetchRaw does the I/O; assembleView is pure, so `verify` can rebuild a decision from stored raw inputs.
import type { Mandate } from "../core/mandate.js";
import type { LiquidityView, MarketView, SafetyView } from "../core/guards.js";
import type { SizingMarket } from "../core/sizing.js";
import type { Candle, Trade } from "../core/stats.js";
import { adtv, intradayProfile, median, priceAt, twap, vwap, washStats } from "../core/stats.js";
import { liquidityL } from "../core/impact.js";
import type { GeckoClient, Provenance } from "../data/gecko.js";
import type { LiquidityEvent, PoolSnapshot } from "../data/market.js";
import { fetchCandleRange, fetchCandles, fetchLiquidityEvents, fetchPool, fetchTokenInfo, fetchTrades } from "../data/market.js";

export interface LSnapshot {
  t: number;
  L: number;
}

export interface RawInputs {
  asOf: number;
  pool: PoolSnapshot;
  /** 1-minute candles, last ~16 h. */
  m1: Candle[];
  /** 15-minute candles, last ~15 days (intraday profile). */
  m15: Candle[];
  /** Hourly candles, last ~41 days (ADTV, VWAP_7d). */
  h1: Candle[];
  trades: Trade[];
  token: SafetyView | null;
  /** liquidity_events in the last 75 min (Analyst key), or null when unavailable. */
  liqEvents: LiquidityEvent[] | null;
  /** Earlier L = sqrt(xy) snapshots this desk stored (keyless fallback for R1). */
  prevL: LSnapshot[];
  provs: Provenance[];
}

/** Slow-moving inputs (15-min and hourly candles, token info) are reused for up to an hour. */
const slowCache = new Map<string, { at: number; value: any }>();
async function cached<T>(key: string, ttlSec: number, now: number, f: () => Promise<T>): Promise<T> {
  const hit = slowCache.get(key);
  if (hit && now - hit.at < ttlSec) return hit.value as T;
  const value = await f();
  slowCache.set(key, { at: now, value });
  return value;
}

export async function fetchRaw(c: GeckoClient, m: Mandate, asOf: number, prevL: LSnapshot[], log: (s: string) => void = () => {}): Promise<RawInputs> {
  const provs: Provenance[] = [];
  const pool = await fetchPool(c, m.pool);
  provs.push(pool.prov);
  const m1 = await fetchCandles(c, m.pool, "minute", 1, { limit: 1000 });
  provs.push(m1.prov);
  const m15 = await cached(`m15:${m.pool}`, 3600, asOf, () => fetchCandleRange(c, m.pool, "minute", 15, asOf - 15 * 86400, asOf + 60));
  provs.push(...m15.provs);
  const h1 = await cached(`h1:${m.pool}`, 1800, asOf, () => fetchCandles(c, m.pool, "hour", 1, { limit: 1000 }));
  provs.push(h1.prov);
  const tr = await fetchTrades(c, m.pool, m.token.mint);
  provs.push(tr.prov);
  let token: SafetyView | null = null;
  try {
    const ti = await cached(`ti:${m.token.mint}`, 6 * 3600, asOf, () => fetchTokenInfo(c, m.token.mint));
    token = { mintAuthority: ti.info.mintAuthority, freezeAuthority: ti.info.freezeAuthority, isHoneypot: ti.info.isHoneypot };
    provs.push(ti.prov);
  } catch (e) {
    log(`token info unavailable: ${(e as Error).message}`);
  }
  let liqEvents: LiquidityEvent[] | null = null;
  if (c.hasAnalyst) {
    try {
      const le = await fetchLiquidityEvents(c, m.pool, asOf - 75 * 60);
      liqEvents = le.events;
      provs.push(...le.provs);
    } catch (e) {
      log(`liquidity_events unavailable: ${(e as Error).message}`);
    }
  }
  return { asOf, pool, m1: m1.candles, m15: m15.candles, h1: h1.candles, trades: tr.trades, token, liqEvents, prevL, provs };
}

/** R1 inputs from liquidity_events (preferred) or from two L snapshots (fallback). */
export function liquidityView(raw: Pick<RawInputs, "asOf" | "pool" | "liqEvents" | "prevL">): LiquidityView {
  const Lnow = liquidityL(raw.pool.x, raw.pool.y);
  if (raw.liqEvents) {
    const from = raw.asOf - 3600;
    const ev = raw.liqEvents.filter((e) => e.t >= from && e.t <= raw.asOf);
    let removed = 0;
    let added = 0;
    let maxRemove = 0;
    for (const e of ev) {
      const l = Math.sqrt(e.base * e.quote);
      if (e.kind === "remove") {
        removed += l;
        maxRemove = Math.max(maxRemove, l);
      } else added += l;
    }
    // Fractions of the liquidity that was there before the window's net change.
    const before = Lnow + removed - added;
    const denom = before > 0 ? before : Lnow;
    return { method: "events", netRemovalFrac: (removed - added) / denom, maxSingleRemoveFrac: maxRemove / denom, windowMinutes: 60, events: ev.length };
  }
  // Snapshot fallback: the stored snapshot closest to 60 min old, at least 15 min old.
  const candidates = raw.prevL.filter((s) => raw.asOf - s.t >= 15 * 60 && raw.asOf - s.t <= 75 * 60);
  if (!candidates.length || !(Lnow > 0))
    return {
      method: "none",
      netRemovalFrac: null,
      maxSingleRemoveFrac: null,
      windowMinutes: null,
      note: "no liquidity history yet: liquidity_events needs an Analyst key, and this desk has no pool snapshot 15-75 min old",
    };
  const prev = candidates.reduce((a, b) => (Math.abs(raw.asOf - a.t - 3600) <= Math.abs(raw.asOf - b.t - 3600) ? a : b));
  return {
    method: "snapshots",
    netRemovalFrac: (prev.L - Lnow) / prev.L,
    maxSingleRemoveFrac: null,
    windowMinutes: Math.round((raw.asOf - prev.t) / 60),
  };
}

export function assembleView(raw: RawInputs, m: Mandate): { view: MarketView; market: Omit<SizingMarket, "premium">; notes: string[] } {
  const t = raw.asOf;
  const notes: string[] = [];
  const p = priceAt(raw.m1, 60, t);
  const p1h = priceAt(raw.m1, 60, t - 3600);

  // Wash window: the last 60 min, or whatever the trades we have cover. The endpoint returns the last 300
  // trades; truncation is judged on the full response, before trades after asOf are dropped.
  const truncated = raw.trades.length >= 300;
  const oldest = raw.trades.reduce((a, x) => Math.min(a, x.t), t);
  const recent = raw.trades.filter((x) => x.t <= t);
  const from = Math.max(t - 3600, truncated ? oldest : t - 3600);
  const coverage = Math.round((t - from) / 60);
  if (coverage < 60) notes.push(`R2 window covers ${coverage} min (the 300 most recent trades)`);
  const wash = recent.length || raw.pool.tx.h1.buys + raw.pool.tx.h1.sells === 0 ? washStats(recent, from, t + 1, m.allowlist) : null;

  const hourVols = raw.h1.filter((c) => c.t >= t - 7 * 86400 && c.t + 3600 <= t).map((c) => c.v);
  const quoteUsd = Number.isFinite(raw.pool.quotePriceUsd) ? raw.pool.quotePriceUsd : 1;
  const yEff = raw.pool.y * quoteUsd;

  const view: MarketView = {
    asOf: t,
    price: p?.price ?? null,
    newestCandleClose: p?.candleClose ?? null,
    snapshotAt: raw.pool.prov.fetchedAt,
    tradesPerHour: raw.pool.tx.h1.buys + raw.pool.tx.h1.sells,
    liquidity: liquidityView(raw),
    wash,
    washCoverageMinutes: coverage,
    volume1h: raw.pool.volumeUsd.h1,
    medianHourlyVolume7d: hourVols.length ? median(hourVols) : null,
    traders1h: raw.pool.tx.h1.uniqueTraders,
    tradersBaselinePerHour: raw.pool.tx.h24.uniqueTraders === null ? null : raw.pool.tx.h24.uniqueTraders / 24,
    price1hAgo: p1h?.price ?? null,
    twap30m: twap(raw.m1, 60, t - 1800, t),
    vwap7d: vwap(raw.h1, 3600, t - 7 * 86400, t),
    safety: raw.token,
  };

  const fullDays = Math.min(14, Math.floor((t - (raw.m15[0]?.t ?? t)) / 86400));
  const profile = intradayProfile(raw.m15, 900, m.slotMinutes, t, Math.max(1, fullDays));
  if (fullDays < 14) notes.push(`intraday profile from ${fullDays} full days`);
  // Clean realized volume: last hour's volume less the round-trip share, scaled to one slot.
  const rt = wash?.roundTripShare ?? 0;
  const volumeTrailSlot = (raw.pool.volumeUsd.h1 * (1 - rt) * m.slotMinutes) / 60;
  return {
    view,
    market: { profile, adtv28: adtv(raw.h1, 3600, t, 28), volumeTrailSlot, yEff },
    notes,
  };
}
