// The mandate is the policy a treasury's multisig approves. Its hash goes into
// the memo of the Squads config transaction that creates the spending limit,
// and the desk refuses to run if its local mandate hashes differently.
import { sha256Hex, canonicalJson } from "./hash.js";

export interface GuardParams {
  /** R0: max age (s) of the newest candle / snapshot when the pool trades > busyTradesPerHour. */
  staleMaxSec: number;
  /** R0: in quieter pools a candle can be older, up to this (s). */
  staleMaxSecQuiet: number;
  busyTradesPerHour: number;
  /** R1: net LP removal over the window, as a fraction of L, that skips. */
  lpNetRemovalSkip: number;
  /** R1: a single removal this large pauses the desk. */
  lpSingleRemovePause: number;
  lpCooldownHours: number;
  lpPauseHours: number;
  /** R2: round-trip share of volume that skips. */
  roundTripMax: number;
  /** R2: one wallet's share of buy volume that skips (only when buy volume >= topBuyerMinUsd). */
  topBuyerMax: number;
  topBuyerMinUsd: number;
  /** R2: fewer effective traders than this skips (only when window volume >= nEffMinUsd). */
  nEffMin: number;
  nEffMinUsd: number;
  /** R2 "volume without people": hourly volume >= volX x its 7-day median while traders <= tradersX x baseline. */
  volNoPeopleVolX: number;
  volNoPeopleTradersX: number;
  /** R2 can't check when the trades on hand cover fewer minutes than this (the trades endpoint returns the last 300). */
  washMinCoverageMin: number;
  /** R3: 1h return and premium that together skip, and the cooldown. */
  spikeReturn1h: number;
  spikePremium: number;
  spikeCooldownHours: number;
  /** R3: |price / TWAP_30m - 1| above this skips (arrival not stable). */
  twapDevMax: number;
  /** R4: quote worse than modeled by more than this skips (bps). */
  quoteGapMaxBps: number;
  /** R4: quote better than modeled by more than this skips and flags (bps, negative). */
  quoteGapMinBps: number;
  /** R6: the slippage ceiling (bps). */
  slippageMaxBps: number;
  slippageMinBps: number;
  slippagePadBps: number;
}

export interface Mandate {
  version: 1;
  name: string;
  /** The token being bought back. */
  token: { mint: string; symbol: string; decimals: number };
  /** The quote asset spent (USDC on mainnet). */
  quote: { mint: string; symbol: string; decimals: number };
  /** The pool Harbor reads as its reference market (GeckoTerminal/CoinGecko onchain pool address). */
  pool: string;
  /** Pools fee used by the impact model, in bps (PumpSwap documents 30 bps total for non-canonical pools). */
  poolFeeBps: number;
  /** B_d: the soft daily budget in USD. */
  dailyBudgetUsd: number;
  /** C: unspent budget carried to the next day is capped at C x B_d. */
  carryCap: number;
  /** H: the onchain Squads spending limit per day, (1 + C) x B_d. */
  hardCapUsd: number;
  slotMinutes: number;
  /** rho: max share of the slot's expected/realized clean volume. */
  participation: number;
  /** rho_day: max share of ADTV_28d spent in a day. */
  participationDay: number;
  /** pi_max: no buying above this premium to the 7-day VWAP. */
  premiumMax: number;
  /** I_max: modeled price impact cap (bps, fee excluded). */
  impactMaxBps: number;
  /** kappa: the catch-up cap is kappa x B_d / slots-per-day. */
  catchupKappa: number;
  /** s_min floor in USD; the effective floor is max(this, fixed cost / 10 bps). */
  minSliceUsd: number;
  /** Fixed cost of one slice transaction in USD (base + priority fee). */
  fixedCostUsd: number;
  /** Wallets whose trades R2 ignores (declared market makers, other buyback programs). */
  allowlist: string[];
  guards: GuardParams;
  /** Token authorities the multisig approved; any change pauses the desk (R5). */
  tokenSafety: { mintAuthority: string; freezeAuthority: string };
  /** What happens to bought tokens. */
  disposal: "burn";
}

export const DEFAULT_GUARDS: GuardParams = {
  staleMaxSec: 300,
  staleMaxSecQuiet: 3600,
  busyTradesPerHour: 50,
  lpNetRemovalSkip: 0.1,
  lpSingleRemovePause: 0.25,
  lpCooldownHours: 6,
  lpPauseHours: 24,
  roundTripMax: 0.4,
  topBuyerMax: 0.35,
  topBuyerMinUsd: 1000,
  nEffMin: 5,
  nEffMinUsd: 1000,
  volNoPeopleVolX: 3,
  volNoPeopleTradersX: 1.2,
  washMinCoverageMin: 10,
  spikeReturn1h: 0.08,
  spikePremium: 0.03,
  spikeCooldownHours: 2,
  twapDevMax: 0.03,
  quoteGapMaxBps: 50,
  quoteGapMinBps: -100,
  slippageMaxBps: 100,
  slippageMinBps: 10,
  slippagePadBps: 25,
};

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** The demo mandate: a toy-sized PUMP buyback (not affiliated with Pump.fun). */
export function demoMandate(overrides: Partial<Mandate> = {}): Mandate {
  const dailyBudgetUsd = overrides.dailyBudgetUsd ?? 20;
  const carryCap = overrides.carryCap ?? 0.5;
  return {
    version: 1,
    name: "demo-pump-buyback",
    token: { mint: "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn", symbol: "PUMP", decimals: 6 },
    quote: { mint: USDC_MINT, symbol: "USDC", decimals: 6 },
    pool: "2uF4Xh61rDwxnG9woyxsVQP7zuA6kLFpb3NvnRQeoiSd",
    poolFeeBps: 30,
    dailyBudgetUsd,
    carryCap,
    hardCapUsd: round6((1 + carryCap) * dailyBudgetUsd),
    slotMinutes: 15,
    participation: 0.05,
    participationDay: 0.1,
    premiumMax: 0.04,
    impactMaxBps: 50,
    catchupKappa: 4,
    minSliceUsd: 1,
    fixedCostUsd: 0.0006, // 5,000 lamports base + 50k CU x 100k micro-lamports priority = 10,000 lamports at ~$60/SOL
    allowlist: [],
    guards: { ...DEFAULT_GUARDS },
    tokenSafety: { mintAuthority: "no", freezeAuthority: "no" },
    disposal: "burn",
    ...overrides,
  };
}

/** Checks the mandate is internally consistent. Returns a list of problems (empty = valid). */
export function validateMandate(m: Mandate): string[] {
  const p: string[] = [];
  if (m.version !== 1) p.push("version must be 1");
  if (!(m.dailyBudgetUsd > 0)) p.push("dailyBudgetUsd must be > 0");
  if (!(m.carryCap >= 0 && m.carryCap <= 1)) p.push("carryCap must be in [0, 1]");
  if (Math.abs(m.hardCapUsd - (1 + m.carryCap) * m.dailyBudgetUsd) > 1e-6)
    p.push("hardCapUsd must equal (1 + carryCap) x dailyBudgetUsd");
  if (1440 % m.slotMinutes !== 0) p.push("slotMinutes must divide a day");
  if (!(m.participation > 0 && m.participation <= 0.25)) p.push("participation must be in (0, 0.25]");
  if (!(m.participationDay > 0 && m.participationDay <= 0.25)) p.push("participationDay must be in (0, 0.25] (10b-18's ceiling is 25%)");
  if (!(m.premiumMax > 0)) p.push("premiumMax must be > 0");
  if (!(m.impactMaxBps > 0)) p.push("impactMaxBps must be > 0");
  if (!(m.poolFeeBps >= 0 && m.poolFeeBps < 1000)) p.push("poolFeeBps must be in [0, 1000)");
  if (!(m.minSliceUsd > 0)) p.push("minSliceUsd must be > 0");
  if (m.guards.quoteGapMinBps >= 0) p.push("guards.quoteGapMinBps must be negative");
  return p;
}

export function mandateHash(m: Mandate): string {
  return sha256Hex(canonicalJson(m));
}

export function slotsPerDay(m: Pick<Mandate, "slotMinutes">): number {
  return 1440 / m.slotMinutes;
}

function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}
