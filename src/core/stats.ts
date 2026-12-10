// Market statistics from candles and trades. Pure: callers pass "now"; nothing here reads a clock.

export interface Candle {
  /** Open time, unix seconds. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Volume in USD. */
  v: number;
}

export interface Trade {
  /** Block time, unix seconds. */
  t: number;
  wallet: string;
  kind: "buy" | "sell";
  usd: number;
  /** Token price in USD for this trade. */
  price: number;
  tx: string;
  anomalous?: boolean;
}

const DAY = 86400;

export function median(xs: number[]): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Candles whose whole interval ended at or before `asOf` (no look-ahead). */
export function closedBy(candles: Candle[], candleSec: number, asOf: number): Candle[] {
  return candles.filter((c) => c.t + candleSec <= asOf);
}

/**
 * h(k): share of a day's volume that falls in slot k, from the median of each slot's volume
 * over the last `days` full UTC days before `asOf`, normalized to sum to 1. Uniform if no volume.
 */
export function intradayProfile(candles: Candle[], candleSec: number, slotMinutes: number, asOf: number, days = 14): number[] {
  const nSlots = 1440 / slotMinutes;
  const today0 = Math.floor(asOf / DAY) * DAY;
  const start = today0 - days * DAY;
  const perDay: number[][] = Array.from({ length: days }, () => new Array(nSlots).fill(0));
  for (const c of candles) {
    if (c.t < start || c.t + candleSec > today0) continue;
    const d = Math.floor((c.t - start) / DAY);
    const k = Math.floor(((c.t - start) % DAY) / (slotMinutes * 60));
    perDay[d][k] += c.v;
  }
  const med = Array.from({ length: nSlots }, (_, k) => median(perDay.map((row) => row[k])));
  const total = med.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return new Array(nSlots).fill(1 / nSlots);
  return med.map((m) => m / total);
}

/** Daily USD volumes of the last `days` full UTC days before asOf (oldest first). */
export function dailyVolumes(candles: Candle[], candleSec: number, asOf: number, days: number): number[] {
  const today0 = Math.floor(asOf / DAY) * DAY;
  const out = new Array(days).fill(0);
  for (const c of candles) {
    if (c.t + candleSec > today0) continue;
    const d = Math.floor((today0 - c.t - 1) / DAY);
    if (d >= 0 && d < days) out[days - 1 - d] += c.v;
  }
  return out;
}

/** ADTV: the median of the last `days` daily volumes (10b-18 uses a four-week ADTV). */
export function adtv(candles: Candle[], candleSec: number, asOf: number, days = 28): number {
  return median(dailyVolumes(candles, candleSec, asOf, days));
}

/** Volume-weighted typical price (h+l+c)/3 over closed candles in [from, to). Null without volume. */
export function vwap(candles: Candle[], candleSec: number, from: number, to: number): number | null {
  let pv = 0;
  let v = 0;
  for (const c of candles) {
    if (c.t < from || c.t + candleSec > to) continue;
    pv += ((c.h + c.l + c.c) / 3) * c.v;
    v += c.v;
  }
  return v > 0 ? pv / v : null;
}

/** Equal-weight mean of closes over closed candles in [from, to). Null if none. */
export function twap(candles: Candle[], candleSec: number, from: number, to: number): number | null {
  let s = 0;
  let n = 0;
  for (const c of candles) {
    if (c.t < from || c.t + candleSec > to) continue;
    s += c.c;
    n++;
  }
  return n > 0 ? s / n : null;
}

/** Close of the latest candle that closed at or before t. */
export function priceAt(candles: Candle[], candleSec: number, t: number): { price: number; candleClose: number } | null {
  let best: Candle | null = null;
  for (const c of candles) {
    if (c.t + candleSec <= t && (!best || c.t > best.t)) best = c;
  }
  return best ? { price: best.c, candleClose: best.t + candleSec } : null;
}

/** USD volume of closed candles in [from, to). */
export function volumeBetween(candles: Candle[], candleSec: number, from: number, to: number): number {
  let v = 0;
  for (const c of candles) if (c.t >= from && c.t + candleSec <= to) v += c.v;
  return v;
}

export interface WashStats {
  windowStart: number;
  windowEnd: number;
  trades: number;
  wallets: number;
  volumeUsd: number;
  buyVolumeUsd: number;
  /** Σ_w 2 min(buy_w, sell_w) / V: volume that went in and out through the same wallet. */
  roundTripShare: number;
  /** max_w buy_w / buy volume. */
  topBuyerShare: number;
  topBuyer: string | null;
  /** 1 / Σ s_w², s_w = wallet share of volume: the "number of equal-sized traders" this volume is worth. */
  nEff: number;
  /** Trades excluded because their wallet is on the mandate allowlist or CoinGecko marks them anomalous. */
  excludedTrades: number;
}

export function washStats(trades: Trade[], from: number, to: number, allowlist: string[] = []): WashStats {
  const allow = new Set(allowlist);
  const per = new Map<string, { buy: number; sell: number }>();
  let n = 0;
  let excluded = 0;
  for (const tr of trades) {
    if (tr.t < from || tr.t >= to) continue;
    if (allow.has(tr.wallet) || tr.anomalous) {
      excluded++;
      continue;
    }
    n++;
    const w = per.get(tr.wallet) ?? { buy: 0, sell: 0 };
    if (tr.kind === "buy") w.buy += tr.usd;
    else w.sell += tr.usd;
    per.set(tr.wallet, w);
  }
  let V = 0;
  let B = 0;
  let rt = 0;
  let top = 0;
  let topW: string | null = null;
  for (const [addr, w] of per) {
    V += w.buy + w.sell;
    B += w.buy;
    rt += 2 * Math.min(w.buy, w.sell);
    if (w.buy > top) {
      top = w.buy;
      topW = addr;
    }
  }
  let hhi = 0;
  if (V > 0) for (const w of per.values()) hhi += ((w.buy + w.sell) / V) ** 2;
  return {
    windowStart: from,
    windowEnd: to,
    trades: n,
    wallets: per.size,
    volumeUsd: V,
    buyVolumeUsd: B,
    roundTripShare: V > 0 ? rt / V : 0,
    topBuyerShare: B > 0 ? top / B : 0,
    topBuyer: topW,
    nEff: hhi > 0 ? 1 / hhi : 0,
    excludedTrades: excluded,
  };
}
