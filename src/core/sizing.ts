// Slice sizing. For slot k the slice is the minimum of seven terms:
//   s = min(s_sched, s_part, s_imp, s_catchup, B_day_rem, H_onchain_rem); below s_min -> no trade.
import type { Mandate } from "./mandate.js";
import { slotsPerDay } from "./mandate.js";
import { impactCap } from "./impact.js";

/** Per-UTC-day spend accounting. */
export interface DayLedger {
  /** UTC day index (unix seconds / 86400, floored). */
  day: number;
  /** Unspent budget carried in from yesterday (<= C x B_d). */
  carryIn: number;
  /** USD spent so far today. */
  spent: number;
  /** First slot the desk ran on this day (a desk that starts mid-day gets a pro-rated budget). */
  startSlot?: number;
}

export interface SizingMarket {
  /** h(k): intraday volume profile, sums to 1. */
  profile: number[];
  /** ADTV_28d in USD (clean volume across the token's pools). */
  adtv28: number;
  /** Realized clean volume in the last 60 min, scaled to one slot. */
  volumeTrailSlot: number;
  /** Effective CPMM quote depth in USD, Y_eff = Σ y_i. */
  yEff: number;
  /** Premium over 7d VWAP, pi = P / VWAP_7d - 1. */
  premium: number;
}

export type SizingTerm = "schedule" | "participation" | "participation_day" | "impact" | "catchup" | "budget_day" | "onchain_cap";

export interface SizingResult {
  slot: number;
  /** The chosen slice in USD, floored to 1e-6. 0 when below the minimum. */
  size: number;
  /** The unrounded minimum of the terms. */
  raw: number;
  binding: SizingTerm;
  terms: Record<SizingTerm, number>;
  /** Pieces of the schedule term. */
  schedule: { base: number; multiplier: number; backlog: number; slotsLeft: number };
  minSlice: number;
  belowMin: boolean;
}

/** m(pi) = clip(1 - pi / pi_max, 0, 1.5): 1 at VWAP, up to 1.5x below it, 0 at pi_max. */
export function premiumMultiplier(premium: number, premiumMax: number): number {
  return Math.min(Math.max(1 - premium / premiumMax, 0), 1.5);
}

/** Σ_{start<=j<k} B_d h(j): what the schedule planned before slot k. */
export function plannedBefore(profile: number[], k: number, dailyBudget: number, start = 0): number {
  let s = 0;
  for (let j = start; j < k; j++) s += profile[j];
  return s * dailyBudget;
}

/** Share of today's schedule from the desk's first slot on: 1 for a full day. */
export function dayShare(profile: number[], start = 0): number {
  let s = 0;
  for (let j = start; j < profile.length; j++) s += profile[j];
  return Math.min(1, s);
}

/** The effective economic minimum: max(minSliceUsd, fixed cost / 10 bps). */
export function minSlice(m: Mandate): number {
  return Math.max(m.minSliceUsd, m.fixedCostUsd / 0.001);
}

export function sizeSlice(
  m: Mandate,
  k: number,
  mk: SizingMarket,
  ledger: DayLedger,
  onchainRemainingUsd: number,
): SizingResult {
  const n = slotsPerDay(m);
  if (k < 0 || k >= n) throw new Error(`slot ${k} out of range`);
  const Bd = m.dailyBudgetUsd;
  const h = mk.profile[k] ?? 1 / n;

  const base = Bd * h;
  const mult = premiumMultiplier(mk.premium, m.premiumMax);
  const start = Math.min(ledger.startSlot ?? 0, k);
  const backlog = Math.max(0, ledger.carryIn + plannedBefore(mk.profile, k, Bd, start) - ledger.spent);
  const slotsLeft = n - k;
  // Spread the backlog over the rest of the day. When that is below the minimum slice but what is owed
  // so far (this slot + backlog) has reached it, fire one minimum slice: small budgets then buy about
  // every s_min / (B_d·h) slots instead of waiting for the evening, when the spread finally clears s_min.
  const spread = base * mult + backlog / slotsLeft;
  const owed = base * mult + backlog;
  const sMinSched = minSlice(m);
  const sched = spread < sMinSched && owed >= sMinSched ? sMinSched : spread;

  const expectedSlotVol = mk.adtv28 * h;
  const part = m.participation * Math.max(0, Math.min(expectedSlotVol, mk.volumeTrailSlot));
  const partDay = Math.max(0, m.participationDay * mk.adtv28 - ledger.spent);
  const imp = impactCap(mk.yEff, m.impactMaxBps, m.poolFeeBps);
  // κ·B_d/n stops a backlog turning into one big dump. It never sits below the minimum slice:
  // with a small budget (the demo's $20/day gives κ·B_d/96 = $0.83 < $1) the desk could otherwise never buy.
  const catchup = Math.max((m.catchupKappa * Bd) / n, minSlice(m));
  const budgetDay = Math.max(0, Bd * dayShare(mk.profile, start) + ledger.carryIn - ledger.spent);
  const cap = Math.max(0, onchainRemainingUsd);

  const terms: Record<SizingTerm, number> = {
    schedule: sched,
    participation: part,
    participation_day: partDay,
    impact: imp,
    catchup,
    budget_day: budgetDay,
    onchain_cap: cap,
  };
  let binding: SizingTerm = "schedule";
  let raw = Infinity;
  for (const [name, v] of Object.entries(terms) as [SizingTerm, number][]) {
    const x = Number.isFinite(v) ? v : 0;
    if (x < raw) {
      raw = x;
      binding = name;
    }
  }
  const floor6 = Math.floor(raw * 1e6) / 1e6;
  const sMin = minSlice(m);
  const belowMin = floor6 < sMin;
  return {
    slot: k,
    size: belowMin ? 0 : floor6,
    raw,
    binding,
    terms,
    schedule: { base, multiplier: mult, backlog, slotsLeft },
    minSlice: sMin,
    belowMin,
  };
}

/** Closes a day: unspent budget carries over up to C x B_d; the rest is reported forfeited. */
export function closeDay(m: Mandate, ledger: DayLedger): { carryOut: number; forfeited: number } {
  const unspent = Math.max(0, m.dailyBudgetUsd + ledger.carryIn - ledger.spent);
  const carryOut = Math.min(unspent, m.carryCap * m.dailyBudgetUsd);
  return { carryOut, forfeited: unspent - carryOut };
}

/** Rolls the ledger to `day`, carrying over across any skipped days. */
export function rollLedger(m: Mandate, ledger: DayLedger | null, day: number, firstSlot = 0): DayLedger {
  if (!ledger) return { day, carryIn: 0, spent: 0, startSlot: firstSlot };
  if (ledger.day === day) return ledger;
  let cur = ledger;
  while (cur.day < day) {
    const { carryOut } = closeDay(m, cur);
    cur = { day: cur.day + 1, carryIn: carryOut, spent: 0 };
  }
  return cur;
}
