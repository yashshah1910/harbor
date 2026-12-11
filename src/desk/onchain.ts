// Checks a devnet desk ledger against the chain:
//   - every memo the ledger claims was sent, and every hourly root, must be a successful transaction signed by
//     the treasury's executor, carrying exactly the ledger's text, landed close to the decision it records (so
//     the ledger was not written after the fact);
//   - a BUY must have gone through the Squads spending limit, moved exactly the ledger's USDC out of the vault
//     and burned exactly the ledger's tokens from the venue pool, with `usd=` in its memo matching. A desk that
//     settles through the burner must have invoked it, the DAMM v2 pool must have paid out exactly the ledger's
//     tokens, the burner must have kept none of them, and its log must show it burned all it bought;
//   - and the other way round: every transaction that touched the spending limit and took USDC out of the vault
//     must be a BUY in the ledger, so a spend the desk left out of its ledger is caught.
// The chain reads are injected so tests run offline; `npm run verify -- --onchain` wires them to the devnet RPC.
import type { DeskStore } from "./store.js";
import type { TickRecord } from "./tick.js";

/** One token account's balance change in a transaction, in UI units (pre/post token balances). */
export interface TokenDelta {
  owner: string;
  mint: string;
  delta: number;
}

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
  tokenDeltas: TokenDelta[];
  /** The transaction's log lines (the burner logs `harbor-burner: in=… bought=… burned=…`). */
  logs?: string[];
}

export interface Treasury {
  chain: string;
  executor: string;
  spendingLimit: string;
  vault?: string;
  /** The vault's USDC token account (derived by verify). */
  vaultUsdc?: string;
  venuePool?: string;
  mockUsdcMint?: string;
  mockTokenMint?: string;
  /** "burner": BUYs pay Harbor's burner, which swaps through `dammPool` and burns; otherwise the venue program. */
  settlement?: string;
  venueProgram?: string;
  dammPool?: string;
}

/** The DAMM v2 pool authority, owner of every DAMM v2 pool's token vaults. */
export const DAMM_POOL_AUTHORITY = "HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC";

export interface OnchainReport {
  memosChecked: number;
  memosOk: number;
  rootsChecked: number;
  rootsOk: number;
  /** Buys whose USDC out of the vault and tokens burned match the ledger to the atomic unit. */
  amountsChecked: number;
  /** Transactions that touched the spending limit, and how many of them took USDC out of the vault. */
  limitTxs: number;
  limitSpends: number;
  /** Decisions the desk recorded without a memo (the memo transaction failed). Disclosed, not hidden. */
  unmemoed: string[];
  problems: string[];
}

/** The spending limit as the chain holds it (decoded from its account). */
export interface LimitAccount {
  multisig: string;
  mint: string;
  amountAtomic: bigint;
  periodDay: boolean;
  members: string[];
  destinations: string[];
}

/**
 * The spending limit read from the chain must be the one the mandate describes: H a day of the ledger's USDC
 * mint, usable only by the executor, payable only to the venue. treasury.json is the desk's own file; this
 * doesn't take its word for any of that.
 */
export function checkLimitAccount(sl: LimitAccount | null, treasury: Treasury & { multisig?: string }, hardCapUsd: number, decimals = 6): string[] {
  if (!sl) return [`spending limit ${treasury.spendingLimit} not found on chain`];
  const p: string[] = [];
  const want = BigInt(Math.round(hardCapUsd * 10 ** decimals));
  if (sl.amountAtomic !== want) p.push(`spending limit amount ${sl.amountAtomic} ≠ the mandate's hard cap ${want} (atomic units)`);
  if (!sl.periodDay) p.push("spending limit period is not one day");
  if (sl.members.length !== 1 || sl.members[0] !== treasury.executor) p.push(`spending limit members ${sl.members.join(", ")} ≠ the executor alone`);
  if (!treasury.venuePool || sl.destinations.length !== 1 || sl.destinations[0] !== treasury.venuePool)
    p.push(`spending limit destinations ${sl.destinations.join(", ") || "(any)"} ≠ the venue alone`);
  if (treasury.mockUsdcMint && sl.mint !== treasury.mockUsdcMint) p.push(`spending limit mint ${sl.mint} ≠ the ledger's USDC ${treasury.mockUsdcMint}`);
  if (treasury.multisig && sl.multisig !== treasury.multisig) p.push(`spending limit belongs to multisig ${sl.multisig}, not ${treasury.multisig}`);
  return p;
}

/** How far a memo's block time may sit from its decision: before it by clock skew, after it by send + confirm. */
export const BEFORE_S = 120;
export const AFTER_S = 900;
/** A root is committed on the first tick after its hour (up to one slot plus jitter later) or when the desk stops. */
export const ROOT_AFTER_S = 1800;

const sumDelta = (tx: TxSummary, owner: string | undefined, mint: string | undefined) =>
  owner && mint ? tx.tokenDeltas.filter((d) => d.owner === owner && d.mint === mint).reduce((a, d) => a + d.delta, 0) : null;

export async function checkOnchain(
  store: DeskStore,
  treasury: Treasury,
  roots: { hour: string; root: string; decisions: number; signature: string | null }[],
  mandateHash8: string,
  squadsProgram: string,
  fetchTx: (sig: string) => Promise<TxSummary | null>,
  /** Every signature that touched an address (newest first is fine). Optional: without it, hidden spends aren't searched for. */
  listSignatures?: (address: string) => Promise<string[]>,
): Promise<OnchainReport> {
  const recs: TickRecord[] = store.records().sort((a, b) => a.t - b.t);
  const out: OnchainReport = { memosChecked: 0, memosOk: 0, rootsChecked: 0, rootsOk: 0, amountsChecked: 0, limitTxs: 0, limitSpends: 0, unmemoed: [], problems: [] };

  const checkTx = async (label: string, sig: string, text: string, t: number, latestOk: number, fill: TickRecord["fill"] | null): Promise<boolean> => {
    const bad = (s: string) => (out.problems.push(`${label}: ${s}`), false);
    const tx = await fetchTx(sig);
    if (!tx) return bad(`transaction ${sig.slice(0, 12)}… not found on ${treasury.chain}`);
    if (tx.err) return bad(`transaction failed onchain (${JSON.stringify(tx.err)})`);
    if (!tx.signers.includes(treasury.executor)) return bad("not signed by the treasury's executor");
    if (!tx.memos.includes(text)) return bad("no memo with exactly the ledger's text");
    if (tx.blockTime == null) return bad("no block time");
    if (tx.blockTime < t - BEFORE_S || tx.blockTime > latestOk) return bad(`landed at ${tx.blockTime}, outside [${t - BEFORE_S}, ${latestOk}]`);
    if (fill) {
      if (!(tx.programs.includes(squadsProgram) && tx.accounts.includes(treasury.spendingLimit))) return bad("a BUY that did not go through the Squads spending limit");
      const usd = text.match(/\|usd=([0-9.]+)/)?.[1];
      if (usd == null || Math.abs(Number(usd) - fill.spentUsd) > 0.005) return bad(`memo usd=${usd} ≠ ledger spend ${fill.spentUsd}`);
      const vaultOut = sumDelta(tx, treasury.vault, treasury.mockUsdcMint);
      const poolBurn = sumDelta(tx, treasury.venuePool, treasury.mockTokenMint);
      if (!treasury.vault || !treasury.mockUsdcMint || !treasury.venuePool || !treasury.mockTokenMint)
        return bad("treasury.json lacks the vault, pool or mints, so this BUY's amounts can't be checked");
      if (vaultOut == null) return bad("the vault's USDC balance did not change in this BUY");
      {
        if (Math.abs(-vaultOut - fill.spentUsd) > 1e-6) return bad(`vault paid ${-vaultOut} USDC onchain, the ledger says ${fill.spentUsd}`);
        if (treasury.settlement === "burner") {
          if (!treasury.venueProgram || !tx.programs.includes(treasury.venueProgram)) return bad("a BUY that did not invoke the burner");
          // Tokens left the DAMM v2 pool's vault, none stayed with the burner, and the burner burned all it bought.
          const poolOut = sumDelta(tx, DAMM_POOL_AUTHORITY, treasury.mockTokenMint) ?? 0;
          if (Math.abs(-poolOut - fill.burned) > 1e-6 * Math.max(1, fill.burned)) return bad(`the pool paid out ${-poolOut} tokens onchain, the ledger says ${fill.burned} burned`);
          if (Math.abs(poolBurn ?? 0) > 0) return bad(`the burner kept ${poolBurn} tokens`);
          const log = (tx.logs ?? []).join("\n").match(/harbor-burner: in=(\d+) bought=(\d+) burned=(\d+)/);
          if (!log) return bad("no burner log in the transaction");
          if (log[2] !== log[3]) return bad(`the burner bought ${log[2]} and burned ${log[3]}`);
        } else if (poolBurn != null && Math.abs(-poolBurn - fill.burned) > 1e-6 * Math.max(1, fill.burned)) return bad(`pool burned ${-poolBurn} onchain, the ledger says ${fill.burned}`);
        out.amountsChecked++;
      }
    }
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
    if (await checkTx(r.sliceId, r.memo.signature, r.memo.text, r.t, r.t + AFTER_S, r.fill ?? null)) out.memosOk++;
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
    if (await checkTx(label, h.signature, text, last, Math.max(hourEnd, last) + ROOT_AFTER_S, null)) out.rootsOk++;
  }

  // Nothing hidden: every successful transaction on the spending limit that took USDC out of the vault is a ledger BUY.
  if (listSignatures && treasury.vault && treasury.mockUsdcMint) {
    const buys = new Set(recs.filter((r) => r.fill && r.memo).map((r) => r.memo!.signature));
    // The limit itself, and the vault's USDC account: a second limit or a vault transaction would show up there.
    const sigs = new Set(await listSignatures(treasury.spendingLimit));
    if (treasury.vaultUsdc) for (const s of await listSignatures(treasury.vaultUsdc)) sigs.add(s);
    for (const sig of sigs) {
      const tx = await fetchTx(sig);
      if (!tx || tx.err) continue;
      out.limitTxs++;
      const vaultOut = sumDelta(tx, treasury.vault, treasury.mockUsdcMint) ?? 0;
      if (vaultOut < 0) {
        out.limitSpends++;
        if (!buys.has(sig)) out.problems.push(`spend ${sig.slice(0, 12)}… took ${-vaultOut} USDC from the vault but is not a BUY in the ledger`);
      }
    }
  }
  return out;
}
