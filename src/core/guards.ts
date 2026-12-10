// Skip and pause rules. Each takes precomputed market numbers and returns a verdict with
// the evidence behind it. Missing data fails closed: CANT_CHECK blocks the buy, because no
// human signs each slice.
import type { GuardParams } from "./mandate.js";
import type { WashStats } from "./stats.js";
import { modeledImpactBps, modeledPremiumBps } from "./impact.js";

export type RuleId = "R0" | "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "PX";
export type Status = "PASS" | "SKIP" | "PAUSE" | "CANT_CHECK" | "NOT_RUN";
export type Evidence = Record<string, number | string | boolean | null>;

export interface RuleResult {
  rule: RuleId;
  name: string;
  status: Status;
  reason: string;
  evidence: Evidence;
  /** For SKIPs that start a cooldown, or PAUSEs: unix seconds until which the desk keeps refusing. */
  until?: number;
}

export const RULE_NAMES: Record<RuleId, string> = {
  R0: "data freshness",
  R1: "LP pull",
  R2: "wash / concentration",
  R3: "spike / unstable arrival",
  R4: "quote vs CoinGecko",
  R5: "token safety",
  R6: "slippage ceiling",
  PX: "premium over 7d VWAP",
};

export interface LiquidityView {
  /** "events": CoinGecko liquidity_events; "snapshots": two include_composition snapshots; "none": no history. */
  method: "events" | "snapshots" | "none";
  /** Net LP removal over the window as a fraction of current L (positive = liquidity left). */
  netRemovalFrac: number | null;
  /** The largest single removal as a fraction of L (events only). */
  maxSingleRemoveFrac: number | null;
  windowMinutes: number | null;
  events?: number;
  note?: string;
}

export interface SafetyView {
  mintAuthority: string | null;
  freezeAuthority: string | null;
  isHoneypot: string | null;
}

export interface MarketView {
  asOf: number;
  /** Reference price P_t in USD. */
  price: number | null;
  /** Close time of the newest candle behind P_t. */
  newestCandleClose: number | null;
  /** When the pool snapshot (reserves) was fetched. */
  snapshotAt: number | null;
  tradesPerHour: number | null;
  liquidity: LiquidityView;
  wash: WashStats | null;
  /** Minutes of trades the wash window actually covers (keyless returns only the last 300 trades). */
  washCoverageMinutes: number | null;
  volume1h: number | null;
  medianHourlyVolume7d: number | null;
  traders1h: number | null;
  tradersBaselinePerHour: number | null;
  price1hAgo: number | null;
  twap30m: number | null;
  vwap7d: number | null;
  safety: SafetyView | null;
}

const pass = (rule: RuleId, reason: string, evidence: Evidence): RuleResult => ({ rule, name: RULE_NAMES[rule], status: "PASS", reason, evidence });
const result = (rule: RuleId, status: Status, reason: string, evidence: Evidence, until?: number): RuleResult => ({
  rule,
  name: RULE_NAMES[rule],
  status,
  reason,
  evidence,
  ...(until !== undefined ? { until } : {}),
});

const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;

/** R0: the inputs are fresh enough to act on. */
export function r0Freshness(v: MarketView, g: GuardParams): RuleResult {
  const ev: Evidence = { newestCandleClose: v.newestCandleClose, snapshotAt: v.snapshotAt, tradesPerHour: v.tradesPerHour };
  if (v.price === null || v.newestCandleClose === null || v.snapshotAt === null)
    return result("R0", "CANT_CHECK", "no recent price candle or pool snapshot", ev);
  const busy = (v.tradesPerHour ?? 0) > g.busyTradesPerHour;
  const maxAge = busy ? g.staleMaxSec : g.staleMaxSecQuiet;
  const candleAge = v.asOf - v.newestCandleClose;
  const snapAge = v.asOf - v.snapshotAt;
  Object.assign(ev, { candleAgeSec: candleAge, snapshotAgeSec: snapAge, maxAgeSec: maxAge });
  if (candleAge > maxAge || snapAge > maxAge)
    return result("R0", "CANT_CHECK", `data is stale: newest candle ${Math.round(candleAge)}s old, snapshot ${Math.round(snapAge)}s old (limit ${maxAge}s)`, ev);
  // A negative age is clock skew between our clock and the API's timestamp; shown as 0 (the evidence keeps the raw value).
  return pass("R0", `data fresh (candle ${Math.max(0, Math.round(candleAge))}s, snapshot ${Math.max(0, Math.round(snapAge))}s)`, ev);
}

/** R1: liquidity providers pulled the pool. */
export function r1LpPull(v: MarketView, g: GuardParams): RuleResult {
  const L = v.liquidity;
  const ev: Evidence = {
    method: L.method,
    netRemovalFrac: L.netRemovalFrac,
    maxSingleRemoveFrac: L.maxSingleRemoveFrac,
    windowMinutes: L.windowMinutes,
    events: L.events ?? null,
  };
  if (L.method === "none" || L.netRemovalFrac === null)
    return result("R1", "CANT_CHECK", L.note ?? "no liquidity history: need liquidity_events or an earlier pool snapshot", ev);
  if (L.maxSingleRemoveFrac !== null && L.maxSingleRemoveFrac >= g.lpSingleRemovePause)
    return result("R1", "PAUSE", `one LP removal took ${pct(L.maxSingleRemoveFrac)} of the pool`, ev, v.asOf + g.lpPauseHours * 3600);
  if (L.netRemovalFrac >= g.lpNetRemovalSkip)
    return result("R1", "SKIP", `LP net removal ${pct(L.netRemovalFrac)} in the last ${L.windowMinutes} min`, ev, v.asOf + g.lpCooldownHours * 3600);
  return pass("R1", `LP net change ${pct(-L.netRemovalFrac)} over ${L.windowMinutes} min (${L.method})`, ev);
}

/** R2: the recent volume is wash-traded, concentrated, or arrived without more people. */
export function r2Wash(v: MarketView, g: GuardParams): RuleResult {
  const w = v.wash;
  if (!w) return result("R2", "CANT_CHECK", "no recent trades to check", {});
  const ev: Evidence = {
    windowMinutes: v.washCoverageMinutes,
    trades: w.trades,
    wallets: w.wallets,
    volumeUsd: round2(w.volumeUsd),
    roundTripShare: round4(w.roundTripShare),
    topBuyerShare: round4(w.topBuyerShare),
    topBuyer: w.topBuyer,
    nEff: round2(w.nEff),
    excludedTrades: w.excludedTrades,
    volume1h: v.volume1h === null ? null : round2(v.volume1h),
    medianHourlyVolume7d: v.medianHourlyVolume7d === null ? null : round2(v.medianHourlyVolume7d),
    traders1h: v.traders1h,
    tradersBaselinePerHour: v.tradersBaselinePerHour === null ? null : round2(v.tradersBaselinePerHour),
  };
  // Fail closed on thin evidence: the pool says it traded in the last hour but we hold almost none of
  // those trades, or the volume-vs-traders check has no baseline to compare against.
  if (v.washCoverageMinutes !== null && v.washCoverageMinutes < g.washMinCoverageMin)
    return result("R2", "CANT_CHECK", `the trades on hand cover only ${v.washCoverageMinutes} min (minimum ${g.washMinCoverageMin})`, ev);
  if (w.trades < 20 && (v.tradesPerHour ?? 0) >= 20)
    return result("R2", "CANT_CHECK", `only ${w.trades} trades in the window while the pool reports ${v.tradesPerHour} in the last hour`, ev);
  if (v.volume1h === null || v.medianHourlyVolume7d === null || v.traders1h === null || !v.tradersBaselinePerHour)
    return result("R2", "CANT_CHECK", "no 7-day volume or trader baseline for the volume-without-people check", ev);
  const reasons: string[] = [];
  if (w.volumeUsd > 0 && w.roundTripShare >= g.roundTripMax) reasons.push(`round-trip ${pct(w.roundTripShare)} of volume`);
  if (w.buyVolumeUsd >= g.topBuyerMinUsd && w.topBuyerShare >= g.topBuyerMax) reasons.push(`one wallet = ${pct(w.topBuyerShare)} of buys`);
  if (w.volumeUsd >= g.nEffMinUsd && w.nEff < g.nEffMin) reasons.push(`only ${w.nEff.toFixed(1)} effective traders`);
  {
    // A pool with no volume over the last 7 days that suddenly trades counts as an unbounded volume jump.
    const vx = v.medianHourlyVolume7d > 0 ? v.volume1h / v.medianHourlyVolume7d : v.volume1h > 0 ? Infinity : 0;
    const tx = v.traders1h / v.tradersBaselinePerHour;
    ev.volumeX = Number.isFinite(vx) ? round2(vx) : null;
    ev.tradersX = round2(tx);
    if (vx >= g.volNoPeopleVolX && tx <= g.volNoPeopleTradersX)
      reasons.push(`${Number.isFinite(vx) ? `volume ${vx.toFixed(1)}x normal` : "volume after 7 days without any"} with traders only ${tx.toFixed(1)}x`);
  }
  if (reasons.length) return result("R2", "SKIP", reasons.join("; "), ev);
  const span = v.washCoverageMinutes !== null && v.washCoverageMinutes < 60 ? ` (last ${v.washCoverageMinutes} min, ${w.trades} trades)` : "";
  return pass("R2", `round-trip ${pct(w.roundTripShare)}, top buyer ${pct(w.topBuyerShare)}, ${w.nEff.toFixed(1)} effective traders${span}`, ev);
}

/** R3: buying into a spike, or an arrival price that is moving too fast to benchmark. */
export function r3Spike(v: MarketView, g: GuardParams): RuleResult {
  const ev: Evidence = { price: v.price, price1hAgo: v.price1hAgo, twap30m: v.twap30m, vwap7d: v.vwap7d };
  if (v.price === null || v.price1hAgo === null || v.twap30m === null || v.vwap7d === null)
    return result("R3", "CANT_CHECK", "missing 1h price history or VWAP", ev);
  const r1h = v.price / v.price1hAgo - 1;
  const dev = v.price / v.twap30m - 1;
  const prem = v.price / v.vwap7d - 1;
  Object.assign(ev, { return1h: round4(r1h), twapDev: round4(dev), premium: round4(prem) });
  if (r1h >= g.spikeReturn1h && prem >= g.spikePremium)
    return result("R3", "SKIP", `spike: +${pct(r1h)} in 1h and ${pct(prem)} over 7d VWAP`, ev, v.asOf + g.spikeCooldownHours * 3600);
  if (Math.abs(dev) >= g.twapDevMax) return result("R3", "SKIP", `price ${pct(dev)} away from its 30m TWAP: arrival not stable`, ev);
  return pass("R3", `1h ${r1h >= 0 ? "+" : ""}${pct(r1h)}, ${pct(dev)} from 30m TWAP`, ev);
}

/** PX: the premium condition. No buying at or above pi_max over the 7-day VWAP. */
export function pxPremium(v: MarketView, premiumMax: number): RuleResult {
  const ev: Evidence = { price: v.price, vwap7d: v.vwap7d, premiumMax };
  if (v.price === null || v.vwap7d === null) return result("PX", "CANT_CHECK", "missing price or 7d VWAP", ev);
  const prem = v.price / v.vwap7d - 1;
  ev.premium = round4(prem);
  if (prem >= premiumMax) return result("PX", "SKIP", `price ${pct(prem, 2)} above 7d VWAP (cap ${pct(premiumMax)})`, ev);
  return pass("PX", `price ${prem >= 0 ? "+" : ""}${pct(prem, 2)} vs 7d VWAP (cap ${pct(premiumMax)})`, ev);
}

/** R5: the token's mint/freeze authority must match what the multisig approved. */
export function r5Safety(v: MarketView, baseline: { mintAuthority: string; freezeAuthority: string }, asOf: number): RuleResult {
  const s = v.safety;
  if (!s) return result("R5", "CANT_CHECK", "no token info", {});
  const ev: Evidence = { ...s, baselineMint: baseline.mintAuthority, baselineFreeze: baseline.freezeAuthority };
  // CoinGecko sometimes returns no authority fields at all: that is unknown, not a change, and must not pause for a year.
  if (s.mintAuthority === null || s.freezeAuthority === null)
    return result("R5", "CANT_CHECK", "token info carries no mint/freeze authority", ev);
  const changes: string[] = [];
  if (s.mintAuthority !== baseline.mintAuthority) changes.push(`mint authority is now "${s.mintAuthority}"`);
  if (s.freezeAuthority !== baseline.freezeAuthority) changes.push(`freeze authority is now "${s.freezeAuthority}"`);
  if (s.isHoneypot === "yes") changes.push("flagged as honeypot");
  if (changes.length) return result("R5", "PAUSE", `${changes.join("; ")}: needs the multisig to re-approve`, ev, asOf + 365 * 86400);
  return pass("R5", `mint authority ${s.mintAuthority}, freeze authority ${s.freezeAuthority}`, ev);
}

/** R6: the slippage tolerance this slice needs: model impact + pad, clamped. Skips above the ceiling. */
export function r6Slippage(sliceUsd: number, yEff: number, feeBps: number, g: GuardParams): RuleResult & { slippageBps: number } {
  const impact = modeledImpactBps(sliceUsd, yEff, feeBps);
  const needed = Math.ceil(impact + g.slippagePadBps);
  const bps = Math.min(Math.max(needed, g.slippageMinBps), g.slippageMaxBps);
  const ev: Evidence = { sliceUsd: round2(sliceUsd), modeledImpactBps: round2(impact), neededBps: needed, slippageBps: bps };
  if (needed > g.slippageMaxBps) return { ...result("R6", "SKIP", `needs ${needed} bps of slippage (ceiling ${g.slippageMaxBps})`, ev), slippageBps: bps };
  return { ...pass("R6", `slippage ${bps} bps (impact ${impact.toFixed(1)} + pad ${g.slippagePadBps})`, ev), slippageBps: bps };
}

/**
 * R4: the executable quote against the CoinGecko-modeled price.
 * P_q = s / out; P_exp = P_cg (1 + modeled all-in premium); g = P_q / P_exp - 1.
 */
export function r4QuoteGap(
  sliceUsd: number,
  quoteOutTokens: number | null,
  priceUsd: number | null,
  yEff: number,
  feeBps: number,
  g: GuardParams,
  route?: string,
): RuleResult {
  if (quoteOutTokens === null || !(quoteOutTokens > 0) || priceUsd === null)
    return result("R4", "CANT_CHECK", "no executable quote", { sliceUsd: round2(sliceUsd), route: route ?? null });
  const pq = sliceUsd / quoteOutTokens;
  const pexp = priceUsd * (1 + modeledPremiumBps(sliceUsd, yEff, feeBps) / 1e4);
  const gapBps = (pq / pexp - 1) * 1e4;
  const ev: Evidence = { sliceUsd: round2(sliceUsd), quotePrice: pq, expectedPrice: pexp, gapBps: round2(gapBps), route: route ?? null };
  if (gapBps > g.quoteGapMaxBps) return result("R4", "SKIP", `route ${gapBps.toFixed(0)} bps worse than the CoinGecko model`, ev);
  if (gapBps < g.quoteGapMinBps)
    return result("R4", "SKIP", `quote ${(-gapBps).toFixed(0)} bps better than the model: stale CoinGecko price or odd route`, ev);
  return pass("R4", `quote ${gapBps >= 0 ? "+" : ""}${gapBps.toFixed(1)} bps vs model`, ev);
}

const round2 = (x: number) => Math.round(x * 100) / 100;
const round4 = (x: number) => Math.round(x * 1e4) / 1e4;
