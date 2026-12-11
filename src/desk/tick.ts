// One decision on the 15-minute grid: fetch -> assemble -> decide -> quote (R4) -> record.
import type { Mandate } from "../core/mandate.js";
import { mandateHash } from "../core/mandate.js";
import { applyQuote, decide, evidenceHash, nextState, slotOf, type Decision, type DecisionInput, type DeskState, type OnchainCap } from "../core/decide.js";
import { rollLedger, type DayLedger } from "../core/sizing.js";
import { cpmmBuy, liquidityL } from "../core/impact.js";
import { canonicalJson, sha256Hex } from "../core/hash.js";
import { volumeBetween } from "../core/stats.js";
import type { GeckoClient } from "../data/gecko.js";
import { jupiterQuote, type JupQuote } from "../data/jupiter.js";
import { assembleView, fetchRaw, type LSnapshot, type RawInputs } from "./view.js";

export interface DeskMemory {
  mandateHash: string;
  ledger: DayLedger | null;
  state: DeskState;
  /** Rolling L snapshots for the keyless R1 fallback. */
  lHistory: LSnapshot[];
  /** Totals since the desk started. */
  totals: { spentUsd: number; tokensBought: number; tokensBurned: number; buys: number; skips: number; waits: number; pauses: number; forfeitedUsd: number };
}

export function freshMemory(m: Mandate): DeskMemory {
  return {
    mandateHash: mandateHash(m),
    ledger: null,
    state: { cooldowns: [], pausedUntil: null, pauseReason: null },
    lHistory: [],
    totals: { spentUsd: 0, tokensBought: 0, tokensBurned: 0, buys: 0, skips: 0, waits: 0, pauses: 0, forfeitedUsd: 0 },
  };
}

export interface TickRecord {
  sliceId: string;
  t: number;
  iso: string;
  action: Decision["action"];
  reason: string;
  decision: Decision;
  evidenceHash: string;
  /** Hash of the raw CoinGecko inputs file, stored separately. */
  rawHash: string;
  quote: { route: string; outAmount: string; priceImpactPct: number } | null;
  market: { price: number | null; vwap7d: number | null; premium: number | null; reserveUsd: number; volume24h: number; adtv28: number; yEff: number };
  notes: string[];
  /** The non-market inputs, so `verify` can rebuild the exact DecisionInput from the raw evidence. */
  ctx: Pick<DecisionInput, "ledger" | "onchain" | "state">;
  /** Filled in by the executor. */
  fill?: FillRecord;
  memo?: { signature: string; cluster: string; text: string };
}

export interface FillRecord {
  mode: "paper" | "devnet" | "local" | "fork";
  spentUsd: number;
  tokensOut: number;
  /** The mainnet-equivalent price of this buy at decision time: the recorded Jupiter quote if there is one, else the CPMM on live reserves. */
  fillPrice: number;
  /** The pool's mid from the same reserve snapshot (quote reserve in USD / token reserve). */
  arrivalPrice: number;
  /** Implementation shortfall: fillPrice vs arrivalPrice, bps (positive = paid more). */
  isBps: number;
  /** Where fillPrice came from, and both candidates, so a receipt shows the route against the pool alone. */
  priceSource?: "jupiter" | "cpmm";
  cpmmPrice?: number;
  jupiterPrice?: number | null;
  /** On local/devnet: what settled on the stand-in venue pool (devnet tokens, not a market price claim). */
  settlement?: { venue: string; price: number; tokensBurned: number };
  modeledPremiumBps: number;
  /** Trade-weighted VWAP of the pool's trades in the 5 minutes before the decision (null if none). */
  recentVwap: number | null;
  /** Fill price vs that VWAP, bps (positive = paid more than the recent market). */
  vsRecentVwapBps: number | null;
  /** This slice as a share of the pool's USD volume in the last slot (1-minute candles). */
  slotParticipation: number | null;
  burned: number;
  signature?: string;
}

export interface TickResult {
  record: TickRecord;
  raw: RawInputs;
  input: DecisionInput;
  memory: DeskMemory;
}

export interface TickDeps {
  gecko: GeckoClient;
  /** Reads the onchain cap. Paper mode passes a function over the simulated ledger. */
  readCap: (ledger: DayLedger) => Promise<OnchainCap>;
  jupiterKey?: string;
  /** Override quoting (tests, devnet). Returns null when no quote can be had. */
  quote?: (m: Mandate, sizeUsd: number, slippageBps: number) => Promise<JupQuote | null>;
  log?: (s: string) => void;
}

export async function runTick(m: Mandate, mem: DeskMemory, t: number, deps: TickDeps): Promise<TickResult> {
  const log = deps.log ?? (() => {});
  const { day, k } = slotOf(t, m.slotMinutes);
  const prevLedger = mem.ledger;
  const ledger = rollLedger(m, mem.ledger, day, k);
  let forfeited = 0;
  if (prevLedger && prevLedger.day < day) {
    // Work out what the roll forfeited (budget above the carry cap).
    let cur = prevLedger;
    while (cur.day < day) {
      const unspent = Math.max(0, m.dailyBudgetUsd + cur.carryIn - cur.spent);
      const carry = Math.min(unspent, m.carryCap * m.dailyBudgetUsd);
      forfeited += unspent - carry;
      cur = { day: cur.day + 1, carryIn: carry, spent: 0 };
    }
  }

  const raw = await fetchRaw(deps.gecko, m, t, mem.lHistory, log);
  const { view, market, notes } = assembleView(raw, m);
  const onchain = await deps.readCap(ledger);
  const input: DecisionInput = { mandate: m, t, view, market, ledger, onchain, state: mem.state };
  let d = decide(input);

  let quote: JupQuote | null = null;
  if (d.action === "BUY" && d.sizing) {
    const q = deps.quote ?? ((mm: Mandate, s: number, slip: number) => jupiterQuote(mm.quote.mint, mm.token.mint, BigInt(Math.floor(s * 10 ** mm.quote.decimals)), slip, deps.jupiterKey));
    quote = await q(m, d.sizing.size, d.slippageBps ?? 50);
    const out = quote ? Number(quote.outAmount) / 10 ** m.token.decimals : null;
    d = applyQuote(d, m, market.yEff, view.price, out, quote?.route);
  }

  const rawHash = sha256Hex(canonicalJson(raw));
  const record: TickRecord = {
    sliceId: d.sliceId,
    t,
    iso: new Date(t * 1000).toISOString(),
    action: d.action,
    reason: d.reason,
    decision: d,
    evidenceHash: evidenceHash(input, d, rawHash),
    rawHash,
    quote: quote ? { route: quote.route, outAmount: quote.outAmount.toString(), priceImpactPct: quote.priceImpactPct } : null,
    market: {
      price: view.price,
      vwap7d: view.vwap7d,
      premium: view.price !== null && view.vwap7d !== null ? view.price / view.vwap7d - 1 : null,
      reserveUsd: raw.pool.reserveUsd,
      volume24h: raw.pool.volumeUsd.h24,
      adtv28: market.adtv28,
      yEff: market.yEff,
    },
    notes,
    ctx: { ledger, onchain, state: mem.state },
  };

  const L = liquidityL(raw.pool.x, raw.pool.y);
  const memory: DeskMemory = {
    ...mem,
    ledger,
    state: nextState(mem.state, d),
    lHistory: [...mem.lHistory.filter((s) => t - s.t <= 3 * 3600), { t: raw.pool.prov.fetchedAt, L }],
    totals: {
      ...mem.totals,
      skips: mem.totals.skips + (d.action === "SKIP" ? 1 : 0),
      waits: mem.totals.waits + (d.action === "WAIT" ? 1 : 0),
      pauses: mem.totals.pauses + (d.action === "PAUSE" || d.action === "HALT" ? 1 : 0),
      forfeitedUsd: mem.totals.forfeitedUsd + forfeited,
    },
  };
  return { record, raw, input, memory };
}

/**
 * The fewest tokens a slice may return: this size at the live pool's mid, after the pool's fee (CPMM convention,
 * price / (1 − f)), less the slippage R6 approved for it (model impact + pad, which excludes the fee). Anything
 * worse fails the whole slice onchain.
 */
export function marketFloorTokens(sizeUsd: number, midUsd: number, feeBps: number, slippageBps: number): number {
  return sizeUsd / ((midUsd / (1 - feeBps / 1e4)) * (1 + slippageBps / 1e4));
}

/** Paper fill: the CPMM on the live reserves at decision time. Used when not executing onchain. */
export function paperFill(raw: RawInputs, sizeUsd: number, feeBps: number, slotMinutes = 15, jupiterOutTokens: number | null = null): FillRecord {
  const qUsd = Number.isFinite(raw.pool.quotePriceUsd) ? raw.pool.quotePriceUsd : 1;
  const b = cpmmBuy(sizeUsd / qUsd, raw.pool.x, raw.pool.y, feeBps);
  // Arrival and the CPMM fill come from the same reserve snapshot, so their gap is fee + impact, not noise
  // between two price feeds.
  const mid = (raw.pool.y * qUsd) / raw.pool.x;
  const cpmmPrice = sizeUsd / b.tokensOut;
  const jupiterPrice = jupiterOutTokens && jupiterOutTokens > 0 ? sizeUsd / jupiterOutTokens : null;
  const fillPrice = jupiterPrice ?? cpmmPrice;
  const tokensOut = jupiterPrice ? jupiterOutTokens! : b.tokensOut;
  return {
    mode: "paper",
    spentUsd: sizeUsd,
    tokensOut,
    fillPrice,
    arrivalPrice: mid,
    isBps: (fillPrice / mid - 1) * 1e4,
    priceSource: jupiterPrice ? "jupiter" : "cpmm",
    cpmmPrice,
    jupiterPrice,
    modeledPremiumBps: b.premiumAllIn * 1e4,
    ...receipt(raw, fillPrice, sizeUsd, slotMinutes),
    burned: tokensOut,
  };
}

/** The receipt's market comparisons for a fill: recent trade VWAP and slot participation. */
export function receipt(raw: RawInputs, fillPrice: number, spentUsd: number, slotMinutes = 15): Pick<FillRecord, "recentVwap" | "vsRecentVwapBps" | "slotParticipation"> {
  let pv = 0;
  let v = 0;
  for (const tr of raw.trades) if (tr.t > raw.asOf - 300 && tr.t <= raw.asOf && tr.price > 0 && tr.usd > 0) {
    pv += tr.price * tr.usd;
    v += tr.usd;
  }
  const recentVwap = v > 0 ? pv / v : null;
  const slotVol = volumeBetween(raw.m1, 60, raw.asOf - slotMinutes * 60, raw.asOf);
  return {
    recentVwap,
    vsRecentVwapBps: recentVwap ? (fillPrice / recentVwap - 1) * 1e4 : null,
    slotParticipation: slotVol > 0 ? spentUsd / slotVol : null,
  };
}

/** Books a fill into memory. */
export function bookFill(mem: DeskMemory, f: FillRecord): DeskMemory {
  if (!mem.ledger) throw new Error("bookFill before any tick");
  return {
    ...mem,
    ledger: { ...mem.ledger, spent: mem.ledger.spent + f.spentUsd },
    totals: {
      ...mem.totals,
      spentUsd: mem.totals.spentUsd + f.spentUsd,
      tokensBought: mem.totals.tokensBought + f.tokensOut,
      tokensBurned: mem.totals.tokensBurned + f.burned,
      buys: mem.totals.buys + 1,
    },
  };
}
