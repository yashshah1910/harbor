// Pre-trade check for a mandate: can this budget be spent in this pool within the mandate's own limits?
// Pure arithmetic on the same caps the desk uses; `npm run mandate` prints it before anyone signs.
import { impactCap, modeledPremiumBps } from "./impact.js";
import { slotsPerDay, type Mandate } from "./mandate.js";
import { minSlice } from "./sizing.js";

export interface Feasibility {
  /** B_d as a share of the pool's 28-day median daily volume. */
  budgetShareOfAdtv: number;
  /** The most the day-participation cap lets the desk spend per day. */
  maxDailyByParticipation: number;
  /** The largest slice the impact cap allows. */
  maxSliceByImpact: number;
  /** A flat-profile slot's share of the budget, and the slice the desk actually sends. */
  scheduledPerSlot: number;
  typicalSlice: number;
  /** Roughly how many slices a day, and the modeled premium (fee included) on one typical slice. */
  slicesPerDay: number;
  typicalPremiumBps: number;
  verdict: "ok" | "tight" | "not-feasible";
  messages: string[];
}

export function feasibility(m: Mandate, mk: { adtv28: number; yEff: number }): Feasibility {
  const n = slotsPerDay(m);
  const sMin = minSlice(m);
  const scheduledPerSlot = m.dailyBudgetUsd / n;
  const maxDailyByParticipation = m.participationDay * mk.adtv28;
  const perSlotParticipation = (m.participation * mk.adtv28) / n;
  const maxSliceByImpact = impactCap(mk.yEff, m.impactMaxBps, m.poolFeeBps);
  const typicalSlice = Math.min(Math.max(scheduledPerSlot, sMin), perSlotParticipation, maxSliceByImpact);
  const slicesPerDay = typicalSlice >= sMin ? Math.min(n, m.dailyBudgetUsd / typicalSlice) : 0;
  const messages: string[] = [];
  let verdict: Feasibility["verdict"] = "ok";
  const budgetShareOfAdtv = mk.adtv28 > 0 ? m.dailyBudgetUsd / mk.adtv28 : Infinity;

  if (!(mk.adtv28 > 0)) {
    verdict = "not-feasible";
    messages.push("the pool has no volume over the last 28 days");
  } else if (m.dailyBudgetUsd > maxDailyByParticipation) {
    verdict = "not-feasible";
    messages.push(
      `the budget is ${(budgetShareOfAdtv * 100).toFixed(1)}% of daily volume, above the ${(m.participationDay * 100).toFixed(0)}% day-participation cap: at most $${maxDailyByParticipation.toFixed(0)}/day can be spent here`,
    );
  } else if (m.dailyBudgetUsd > 0.5 * maxDailyByParticipation) {
    verdict = "tight";
    messages.push(`the budget uses more than half the day-participation cap; quiet days will roll budget forward`);
  }
  if (perSlotParticipation < sMin) {
    verdict = "not-feasible";
    messages.push(`a slot's participation allowance ($${perSlotParticipation.toFixed(2)}) is below the $${sMin.toFixed(2)} minimum slice`);
  }
  if (maxSliceByImpact < sMin) {
    verdict = "not-feasible";
    messages.push(`the pool is too shallow: a $${sMin.toFixed(2)} slice already moves the price more than ${m.impactMaxBps} bps`);
  }
  if (m.hardCapUsd < sMin) {
    verdict = "not-feasible";
    messages.push(`the onchain cap $${m.hardCapUsd} is below the minimum slice`);
  }
  if (!messages.length) messages.push(`about ${slicesPerDay.toFixed(0)} slices a day of about $${typicalSlice.toFixed(2)}`);
  return {
    budgetShareOfAdtv,
    maxDailyByParticipation,
    maxSliceByImpact,
    scheduledPerSlot,
    typicalSlice,
    slicesPerDay,
    typicalPremiumBps: mk.yEff > 0 ? modeledPremiumBps(typicalSlice, mk.yEff, m.poolFeeBps) : Infinity,
    verdict,
    messages,
  };
}
