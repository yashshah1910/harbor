// Two interchangeable backends for the onchain controls:
//   - "local": LiteSVM running the real Squads v4 program bytecode (dumped from a public RPC),
//     plus SPL Token, Associated Token and Memo. Free, keyless, deterministic.
//   - "devnet": the public Solana devnet (or SOLANA_DEVNET_RPC), with a funded payer.
// Both take ordinary web3.js v1 transactions, so the Squads/Harbor code is identical.
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { sha256Hex } from "../core/hash.js";
import bs58 from "bs58";

export const SQUADS_PROGRAM_ID = new PublicKey("SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf");
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

export interface SendResult {
  ok: boolean;
  signature: string;
  logs: string[];
  error: string | null;
  /** Devnet only: sent but neither confirmed nor rejected by the time we stopped asking; it may still have landed. */
  unconfirmed?: boolean;
}

export interface Chain {
  readonly name: "local" | "devnet";
  readonly explorerCluster: string | null;
  send(ixs: TransactionInstruction[], signers: Keypair[], opts?: { skipPreflight?: boolean }): Promise<SendResult>;
  simulate(ixs: TransactionInstruction[], signers: Keypair[]): Promise<SendResult>;
  accountData(pk: PublicKey): Promise<Buffer | null>;
  lamports(pk: PublicKey): Promise<number>;
  /** Gives `pk` SOL: an airdrop locally, a transfer from the payer on devnet. */
  fund(pk: PublicKey, lamports: number): Promise<void>;
  /** Unix time of the cluster clock. */
  now(): Promise<number>;
  rentExempt(len: number): Promise<number>;
  /** Writes an account (local only): used to copy Squads' ProgramConfig from a public cluster. */
  setAccount?(pk: PublicKey, data: Buffer, owner: PublicKey, lamports: number): Promise<void>;
  /** Moves the local clock forward (local only; devnet throws). */
  warp?(seconds: number): Promise<void>;
  /** Sets the local clock (local only): a mainnet fork runs at its snapshot's slot and time. */
  setClock?(unixTimestamp: number, slot: number): Promise<void>;
}

// ---------- local (LiteSVM) ----------

/** Squads v4 program bytes from a public RPC's ProgramData account, cached locally. */
/**
 * sha256 of the Squads v4 program bytes on mainnet-beta (ProgramData Fy3YMJCvwbAXUgUM5b91ucUVA3jYzwWLHL3MwBqKsh8n),
 * as read on 11 Dec 2026. The local proof runs these exact bytes, the build real treasuries use.
 */
export const SQUADS_MAINNET_SHA256 = "dec8d3e0fae58c7c8f2416e5f67c25e673f047afd6dd2bba4a47e0b29a01d34c";

export async function squadsProgramBytes(
  cachePath: string,
  rpc = "https://api.mainnet-beta.solana.com",
  programId: PublicKey = SQUADS_PROGRAM_ID,
): Promise<{ bytes: Buffer; sha256: string; source: string; pinned: boolean }> {
  return programBytes(cachePath, rpc, programId, SQUADS_MAINNET_SHA256);
}

/** A program's bytes from a public RPC's ProgramData account, cached locally and compared with a pinned sha256. */
export async function programBytes(
  cachePath: string,
  rpc: string,
  programId: PublicKey,
  pinnedSha256: string,
): Promise<{ bytes: Buffer; sha256: string; source: string; pinned: boolean }> {
  const SQUADS_MAINNET_SHA256 = pinnedSha256;
  if (existsSync(cachePath)) {
    const bytes = readFileSync(cachePath);
    const sha256 = sha256Hex(bytes);
    return { bytes, sha256, source: `cache ${cachePath}`, pinned: sha256 === SQUADS_MAINNET_SHA256 };
  }
  // Read-only: two public account reads, nothing is signed.
  const conn = new Connection(rpc, "confirmed");
  const prog = await conn.getAccountInfo(programId);
  if (!prog) throw new Error(`program ${programId.toBase58()} not found on ${rpc}`);
  // Upgradeable loader: Program account = [u32 tag=2][32-byte programdata address].
  const programData = new PublicKey(prog.data.subarray(4, 36));
  const pd = await conn.getAccountInfo(programData);
  if (!pd) throw new Error(`ProgramData of ${programId.toBase58()} not found`);
  // ProgramData = [u32 tag=3][u64 slot][u8 option][32 authority] = 45-byte header, then the ELF.
  const bytes = Buffer.from(pd.data.subarray(45));
  const sha256 = sha256Hex(bytes);
  mkdirSync(dirname(cachePath), { recursive: true });
  writeFileSync(cachePath, bytes);
  return { bytes, sha256, source: `${rpc} ProgramData ${programData.toBase58()}`, pinned: sha256 === SQUADS_MAINNET_SHA256 };
}

export async function localChain(squadsBytes: Buffer, extra: { programId: PublicKey; bytes: Buffer }[] = []): Promise<Chain> {
  // LiteSVM 1.x (SBPF v3 support, which devnet now requires for new programs) speaks @solana/kit types;
  // this adapter keeps the rest of Harbor on web3.js by converting at the boundary.
  const { LiteSVM, FailedTransactionMetadata } = await import("litesvm");
  const { address, getTransactionDecoder, lamports: kitLamports } = await import("@solana/kit");
  const A = (pk: PublicKey) => address(pk.toBase58());
  const svm = new LiteSVM().withDefaultPrograms().withBuiltins().withSysvars();
  svm.addProgram(A(SQUADS_PROGRAM_ID), squadsBytes);
  for (const p of extra) svm.addProgram(A(p.programId), p.bytes);
  // Start the clock at real time so Squads' daily period lines up with UTC timestamps.
  const clock = svm.getClock();
  clock.unixTimestamp = BigInt(Math.floor(Date.now() / 1000));
  svm.setClock(clock);
  let counter = 0;
  const decoder = getTransactionDecoder();

  const build = (ixs: TransactionInstruction[], signers: Keypair[]) => {
    const tx = new Transaction();
    // LiteSVM rejects duplicate signatures, so bump the blockhash for every transaction.
    svm.expireBlockhash();
    tx.recentBlockhash = svm.latestBlockhash();
    tx.feePayer = signers[0].publicKey;
    tx.add(...ixs);
    tx.sign(...signers);
    return { tx, kitTx: decoder.decode(tx.serialize()) };
  };
  const toResult = (r: any, tx: Transaction): SendResult => {
    const sig = tx.signature ? bs58.encode(tx.signature) : `unsigned-${++counter}`;
    if (r instanceof FailedTransactionMetadata) {
      const meta = r.meta();
      return { ok: false, signature: `local:${sig}`, logs: meta.logs(), error: JSON.stringify(r.err(), (_k, v) => (typeof v === "bigint" ? v.toString() : v)) };
    }
    const logs = typeof r.logs === "function" ? r.logs() : r.meta?.().logs?.() ?? [];
    return { ok: true, signature: `local:${sig}`, logs, error: null };
  };
  return {
    name: "local",
    explorerCluster: null,
    async send(ixs, signers) {
      const { tx, kitTx } = build(ixs, signers);
      return toResult(svm.sendTransaction(kitTx as any), tx);
    },
    async simulate(ixs, signers) {
      const { tx, kitTx } = build(ixs, signers);
      const r: any = svm.simulateTransaction(kitTx as any);
      if (r instanceof FailedTransactionMetadata) return toResult(r, tx);
      return { ok: true, signature: "simulation", logs: r.meta().logs(), error: null };
    },
    async accountData(pk) {
      const a: any = svm.getAccount(A(pk));
      return a && a.exists && a.lamports > 0n ? Buffer.from(a.data) : null;
    },
    async lamports(pk) {
      return Number(svm.getBalance(A(pk)) ?? 0n);
    },
    async fund(pk, lamports) {
      svm.airdrop(A(pk), kitLamports(BigInt(lamports)));
    },
    async now() {
      return Number(svm.getClock().unixTimestamp);
    },
    async rentExempt(len) {
      return Number(svm.minimumBalanceForRentExemption(BigInt(len)));
    },
    async setAccount(pk, data, owner, lamports) {
      svm.setAccount({ address: A(pk), data: new Uint8Array(data), executable: false, lamports: kitLamports(BigInt(lamports)), programAddress: A(owner), space: BigInt(data.length) } as any);
    },
    async setClock(unixTimestamp, slot) {
      const c = svm.getClock();
      c.unixTimestamp = BigInt(unixTimestamp);
      c.slot = BigInt(slot);
      svm.setClock(c);
      svm.warpToSlot(BigInt(slot));
    },
    async warp(seconds) {
      const c = svm.getClock();
      c.unixTimestamp = c.unixTimestamp + BigInt(seconds);
      c.slot = c.slot + BigInt(Math.ceil(seconds / 0.4));
      svm.setClock(c);
    },
  };
}

// ---------- devnet ----------

/**
 * The public devnet RPC rate-limits hard. Retry any call that fails with 429, with backoff. Resending the same
 * signed transaction is safe: the cluster dedupes it by signature.
 */
export function rateLimited(conn: Connection, tries = 8): Connection {
  return new Proxy(conn, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      return async (...args: unknown[]) => {
        for (let i = 0; ; i++) {
          try {
            return await v.apply(target, args);
          } catch (e: any) {
            if (i >= tries - 1 || !/429|Too Many Requests|rate limit/i.test(String(e?.message ?? e))) throw e;
            await new Promise((r) => setTimeout(r, Math.min(30_000, 1000 * 2 ** i)));
          }
        }
      };
    },
  });
}

export function devnetChain(payer: Keypair, rpc = process.env.SOLANA_DEVNET_RPC || "https://api.devnet.solana.com"): Chain {
  const conn = rateLimited(new Connection(rpc, "confirmed"));
  const run = async (ixs: TransactionInstruction[], signers: Keypair[], skipPreflight: boolean): Promise<SendResult> => {
    const tx = new Transaction();
    const bh = await conn.getLatestBlockhash("confirmed");
    tx.recentBlockhash = bh.blockhash;
    tx.feePayer = signers[0].publicKey;
    tx.add(...ixs);
    tx.sign(...signers);
    let sig: string;
    try {
      sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight, preflightCommitment: "confirmed" });
    } catch (e: any) {
      // Rejected before it reached the cluster (preflight): nothing landed.
      const logs: string[] = e?.logs ?? e?.transactionLogs ?? [];
      return { ok: false, signature: "", logs, error: String(e?.message ?? e) };
    }
    try {
      const conf = await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
      const got = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      const logs = got?.meta?.logMessages ?? [];
      const err = conf.value.err ? JSON.stringify(conf.value.err) : null;
      return { ok: !err, signature: sig, logs, error: err };
    } catch (e: any) {
      // Sent, but confirmation timed out or the blockhash expired: the transaction may still have landed.
      // Ask the cluster before calling it a failure.
      for (let i = 0; i < 6; i++) {
        const st = (await conn.getSignatureStatus(sig, { searchTransactionHistory: true })).value;
        if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
          const got = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
          const err = st.err ? JSON.stringify(st.err) : null;
          return { ok: !err, signature: sig, logs: got?.meta?.logMessages ?? [], error: err };
        }
        await new Promise((r) => setTimeout(r, 5000));
      }
      return { ok: false, signature: sig, logs: [], error: `unconfirmed after timeout: ${String(e?.message ?? e)}`, unconfirmed: true };
    }
  };
  return {
    name: "devnet",
    explorerCluster: "devnet",
    send: (ixs, signers, opts) => run(ixs, signers, opts?.skipPreflight ?? false),
    async simulate(ixs, signers) {
      const tx = new Transaction();
      tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
      tx.feePayer = signers[0].publicKey;
      tx.add(...ixs);
      tx.sign(...signers);
      const r = await conn.simulateTransaction(tx, signers);
      return { ok: !r.value.err, signature: "simulation", logs: r.value.logs ?? [], error: r.value.err ? JSON.stringify(r.value.err) : null };
    },
    async accountData(pk) {
      const a = await conn.getAccountInfo(pk, "confirmed");
      return a ? Buffer.from(a.data) : null;
    },
    lamports: (pk) => conn.getBalance(pk, "confirmed"),
    async fund(pk, lamports) {
      const have = await conn.getBalance(pk, "confirmed");
      if (have >= lamports) return;
      const r = await run([SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: pk, lamports: lamports - have })], [payer], false);
      if (!r.ok) throw new Error(`funding ${pk.toBase58()} failed: ${r.error}`);
    },
    rentExempt: (len) => conn.getMinimumBalanceForRentExemption(len),
    async now() {
      const slot = await conn.getSlot("confirmed");
      return (await conn.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
    },
  };
}

export function explorerTx(chain: Chain, sig: string): string {
  return chain.explorerCluster ? `https://explorer.solana.com/tx/${sig}?cluster=${chain.explorerCluster}` : sig;
}

export function loadOrCreateKeypair(path: string): Keypair {
  if (existsSync(path)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
  const kp = Keypair.generate();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify([...kp.secretKey]), { mode: 0o600 });
  return kp;
}

export const SOL = LAMPORTS_PER_SOL;
