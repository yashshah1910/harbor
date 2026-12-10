// The decision reducer: market view + mandate + ledger -> BUY / SKIP / WAIT / PAUSE / HALT.
// Pure and deterministic, so `verify` can re-run it on stored inputs and get the same answer.
import type { Mandate } from "./mandate.js";
import { mandateHash } from "./mandate.js";
import type { MarketView, RuleId, RuleResult } from "./guards.js";
import { RULE_NAMES } from "./guards.js";
import { pxPremium, r0Freshness, r1LpPull, r2Wash, r3Spike, r4QuoteGap, r5Safety, r6Slippage } from "./guards.js";
import type { DayLedger, SizingMarket, SizingResult } from "./sizing.js";
import { sizeSlice } from "./sizing.js";
import { canonicalJson, sha256Hex } from "./hash.js";

export type Action = "BUY" | "SKIP" | "WAIT" | "PAUSE" | "HALT";

export interface Cooldown {
  rule: string;
  until: number;
  reason: string;
}

export interface DeskState {
  cooldowns: Cooldown[];
  pausedUntil: number | null;
  pauseReason: string | null;
}

export interface OnchainCap {
  /** False once the multisig removed the spending limit (the kill switch). */
  exists: boolean;
  remainingUsd: number;
}

export interface DecisionInput {
  mandate: Mandate;
  /** Decision time (unix s) on the slot grid. */
  t: number;
  view: MarketView;
  market: Omit<SizingMarket, "premium">;
  ledger: DayLedger;
  onchain: OnchainCap;
  state: DeskState;
  /** Backtest ablations: rules to skip (logged NOT_RUN, never block) and whether premium scales the schedule. */
  opts?: { disabled?: RuleId[]; premiumSizing?: boolean; skipHash?: boolean };
}

export interface Decision {
  version: 1;
  mandateHash: string;
  sliceId: string;
  t: number;
  slot: number;
  action: Action;
  reason: string;
  rules: RuleResult[];
  sizing: SizingResult | null;
  slippageBps: number | null;
  /** Cooldowns/pauses this decision starts. */
  newCooldowns: Cooldown[];
  newPause: { until: number; reason: string } | null;
}

export function slotOf(t: number, slotMinutes: number): { day: number; k: number; slotStart: number } {
  const day = Math.floor(t / 86400);
  const k = Math.floor((t - day * 86400) / (slotMinutes * 60));
  return { day, k, slotStart: day * 86400 + k * slotMinutes * 60 };
}

/** Slice id = first 8 hex of the mandate hash + UTC date + slot: one decision per slot, never two. */
export function sliceIdFor(mHash: string, t: number, slotMinutes: number): string {
  const { day, k } = slotOf(t, slotMinutes);
  const date = new Date(day * 86400 * 1000).toISOString().slice(0, 10).replace(/-/g, "");
  return `${mHash.slice(0, 8)}-${date}-${String(k).padStart(3, "0")}`;
}

/** Runs every data rule (all are evaluated and logged, even after the first refusal), then sizes. */
export function decide(input: DecisionInput): Decision {
  const { mandate: m, view: v, t } = input;
  const mHash = input.opts?.skipHash ? "backtest" : mandateHash(m);
  const { k } = slotOf(t, m.slotMinutes);
  const disabled = new Set(input.opts?.disabled ?? []);
  const run = (id: RuleId, f: () => RuleResult): RuleResult =>
    disabled.has(id) ? { rule: id, name: RULE_NAMES[id], status: "NOT_RUN", reason: "not evaluated in this run", evidence: {} } : f();
  const sliceId = sliceIdFor(mHash, t, m.slotMinutes);
  const g = m.guards;

  const rules: RuleResult[] = [
    run("R0", () => r0Freshness(v, g)),
    run("R1", () => r1LpPull(v, g)),
    run("R2", () => r2Wash(v, g)),
    run("R3", () => r3Spike(v, g)),
    run("PX", () => pxPremium(v, m.premiumMax)),
    run("R5", () => r5Safety(v, m.tokenSafety, t)),
  ];
  const base = { version: 1 as const, mandateHash: mHash, sliceId, t, slot: k, rules, slippageBps: null };

  const newCooldowns: Cooldown[] = rules.filter((r) => r.status === "SKIP" && r.until).map((r) => ({ rule: r.rule, until: r.until!, reason: r.reason }));
  const pauseRule = rules.find((r) => r.status === "PAUSE");
  const newPause = pauseRule ? { until: pauseRule.until ?? t + 86400, reason: `${pauseRule.rule} ${pauseRule.reason}` } : null;

  const premiumSizing = input.opts?.premiumSizing ?? true;
  const premium = premiumSizing && v.price !== null && v.vwap7d !== null ? v.price / v.vwap7d - 1 : 0;
  const mk: SizingMarket = { ...input.market, premium };
  const capUsd = input.onchain.exists ? input.onchain.remainingUsd : 0;
  // Sizing is computed on every decision (for the ledger), but only acted on when all rules pass.
  const sizing = Number.isFinite(mk.adtv28) ? sizeSlice(m, k, mk, input.ledger, capUsd) : null;

  if (!input.onchain.exists)
    return { ...base, action: "HALT", reason: "spending limit closed onchain: halted", sizing, newCooldowns, newPause };
  if (newPause) return { ...base, action: "PAUSE", reason: newPause.reason, sizing, newCooldowns, newPause };
  if (input.state.pausedUntil !== null && input.state.pausedUntil > t)
    return { ...base, action: "PAUSE", reason: `paused: ${input.state.pauseReason ?? "unknown"}`, sizing, newCooldowns, newPause: null };

  const blocking = rules.filter((r) => r.status === "SKIP" || r.status === "CANT_CHECK");
  if (blocking.length) {
    const reason = blocking.map((r) => `${r.rule} ${r.status === "CANT_CHECK" ? "can't check: " : ""}${r.reason}`).join(" | ");
    return { ...base, action: "SKIP", reason, sizing, newCooldowns, newPause: null };
  }
  const active = input.state.cooldowns.filter((c) => c.until > t);
  if (active.length) {
    const reason = active.map((c) => `${c.rule} cooldown until ${new Date(c.until * 1000).toISOString().slice(11, 16)}Z (${c.reason})`).join(" | ");
    return { ...base, action: "SKIP", reason, sizing, newCooldowns, newPause: null };
  }
  if (!sizing) return { ...base, action: "SKIP", reason: "no ADTV: can't size", sizing, newCooldowns, newPause: null };
  if (sizing.belowMin)
    return {
      ...base,
      action: "WAIT",
      reason: `slice $${sizing.raw.toFixed(2)} below the $${sizing.minSlice.toFixed(2)} minimum (binding: ${sizing.binding}); carried as backlog`,
      sizing,
      newCooldowns,
      newPause: null,
    };

  if (disabled.has("R6")) return { ...base, rules, action: "BUY", reason: `buy $${sizing.size.toFixed(2)} (binding: ${sizing.binding})`, sizing, newCooldowns, newPause: null };
  const r6 = r6Slippage(sizing.size, mk.yEff, m.poolFeeBps, g);
  const { slippageBps, ...r6Result } = r6;
  rules.push(r6Result);
  if (r6Result.status !== "PASS") return { ...base, rules, action: "SKIP", reason: `R6 ${r6Result.reason}`, sizing, newCooldowns, newPause: null };
  return { ...base, rules, slippageBps, action: "BUY", reason: `buy $${sizing.size.toFixed(2)} (binding: ${sizing.binding})`, sizing, newCooldowns, newPause: null };
}

/** Applies R4 once the executable quote for the sized slice is known. A failed check turns BUY into SKIP. */
export function applyQuote(d: Decision, m: Mandate, yEff: number, price: number | null, quoteOutTokens: number | null, route?: string): Decision {
  if (d.action !== "BUY" || !d.sizing) return d;
  const r4 = r4QuoteGap(d.sizing.size, quoteOutTokens, price, yEff, m.poolFeeBps, m.guards, route);
  const rules = [...d.rules, r4];
  if (r4.status === "PASS") return { ...d, rules };
  return { ...d, rules, action: "SKIP", reason: `R4 ${r4.status === "CANT_CHECK" ? "can't check: " : ""}${r4.reason}` };
}

/** Folds a decision's cooldowns/pause into the desk state. */
export function nextState(s: DeskState, d: Decision): DeskState {
  const cooldowns = [...s.cooldowns.filter((c) => c.until > d.t), ...d.newCooldowns];
  if (d.newPause) return { cooldowns, pausedUntil: d.newPause.until, pauseReason: d.newPause.reason };
  return { ...s, cooldowns };
}

export const EMPTY_STATE: DeskState = { cooldowns: [], pausedUntil: null, pauseReason: null };

/**
 * The evidence bundle hashed into the memo: every input, the decision, and (live) the sha256 of the raw
 * CoinGecko responses the inputs were assembled from, so the memo commits to the data itself.
 */
export function evidenceHash(input: DecisionInput, d: Decision, rawHash?: string): string {
  return sha256Hex(canonicalJson(rawHash ? { input, decision: d, rawHash } : { input, decision: d }));
}
