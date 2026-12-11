// Checks a devnet desk ledger against the chain: every memo the ledger claims was sent, and every hourly
// root, must be a successful transaction signed by the treasury's executor, carrying exactly the text the
// ledger holds, landed close to the decision it records (so the ledger was not written after the fact).
// A BUY must also have gone through the Squads spending limit. The fetcher is injected so tests run offline;
// `npm run verify -- --onchain` wires it to the devnet RPC.
import type { DeskStore } from "./store.js";
import type { TickRecord } from "./tick.js";

/** What the checker needs from one transaction. */
export interface TxSummary {
  err: unknown;
  blockTime: number | null;
  signers: string[];
  /** The text of every memo instruction in the transaction. */
  memos: string[];
  /** Every account the transaction touched, and every program it invoked (inner calls included). */
  accounts: string[];
  programs: string[];
}

export interface Treasury {
  chain: string;
  executor: string;
  spendingLimit: string;
}

export interface OnchainReport {
  memosChecked: number;
  memosOk: number;
  rootsChecked: number;
  rootsOk: number;
  /** Decisions the desk recorded without a memo (the memo transaction failed). Disclosed, not hidden. */
  unmemoed: string[];
  problems: string[];
}

/** How far a memo's block time may sit from its decision: before it by clock skew, after it by send + confirm. */
export const BEFORE_S = 120;
export const AFTER_S = 900;
/** A root is committed on the first tick after its hour (up to one slot plus jitter later) or when the desk stops. */
export const ROOT_AFTER_S = 1800;

export async function checkOnchain(
  store: DeskStore,
  treasury: Treasury,
  roots: { hour: string; root: string; decisions: number; signature: string | null }[],
  mandateHash8: string,
  squadsProgram: string,
  fetchTx: (sig: string) => Promise<TxSummary | null>,
): Promise<OnchainReport> {
  const recs: TickRecord[] = store.records().sort((a, b) => a.t - b.t);
  const out: OnchainReport = { memosChecked: 0, memosOk: 0, rootsChecked: 0, rootsOk: 0, unmemoed: [], problems: [] };

  const checkTx = async (label: string, sig: string, text: string, t: number, latestOk: number, buy: boolean): Promise<boolean> => {
    const bad = (s: string) => (out.problems.push(`${label}: ${s}`), false);
    const tx = await fetchTx(sig);
    if (!tx) return bad(`transaction ${sig.slice(0, 12)}… not found on ${treasury.chain}`);
    if (tx.err) return bad(`transaction failed onchain (${JSON.stringify(tx.err)})`);
    if (!tx.signers.includes(treasury.executor)) return bad("not signed by the treasury's executor");
    if (!tx.memos.includes(text)) return bad("no memo with exactly the ledger's text");
    if (tx.blockTime == null) return bad("no block time");
    if (tx.blockTime < t - BEFORE_S || tx.blockTime > latestOk) return bad(`landed at ${tx.blockTime}, outside [${t - BEFORE_S}, ${latestOk}]`);
    if (buy && !(tx.programs.includes(squadsProgram) && tx.accounts.includes(treasury.spendingLimit))) return bad("a BUY that did not go through the Squads spending limit");
    return true;
  };

  for (const r of recs) {
    if (!r.memo) {
      out.unmemoed.push(r.sliceId);
      continue;
    }
    if (r.memo.cluster !== treasury.chain) {
      out.problems.push(`${r.sliceId}: memo is on ${r.memo.cluster}, the treasury on ${treasury.chain}`);
      continue;
    }
    out.memosChecked++;
    if (await checkTx(r.sliceId, r.memo.signature, r.memo.text, r.t, r.t + AFTER_S, !!r.fill)) out.memosOk++;
  }

  for (const h of roots) {
    const label = `root ${h.hour}`;
    out.rootsChecked++;
    if (!h.signature) {
      out.problems.push(`${label}: no transaction (the root memo failed)`);
      continue;
    }
    // The root must land after the last decision it covers, and soon after its hour ends or the desk stops.
    const covered = recs.filter((r) => new Date(r.t * 1000).toISOString().slice(0, 13) === h.hour).slice(0, h.decisions);
    const last = covered.length ? covered[covered.length - 1].t : 0;
    const text = `harbor:v1|m=${mandateHash8}|root|h=${h.hour}|n=${h.decisions}|r=${h.root}`;
    const hourEnd = Date.parse(`${h.hour}:00:00Z`) / 1000 + 3600;
    if (await checkTx(label, h.signature, text, last, Math.max(hourEnd, last) + ROOT_AFTER_S, false)) out.rootsOk++;
  }
  return out;
}
