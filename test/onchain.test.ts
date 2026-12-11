// verify --onchain, offline: a fake chain serves the transactions, and each kind of mismatch is caught.
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeskStore } from "../src/desk/store.js";
import { checkLimitAccount, checkOnchain, type TxSummary } from "../src/desk/onchain.js";

const SQUADS = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf";
const treasury = { chain: "devnet", executor: "EXEC", spendingLimit: "LIMIT", vault: "VAULT", venuePool: "POOL", mockUsdcMint: "USDC", mockTokenMint: "TOK" };
const T = 1797000000; // 2026-12-12T13:20:00Z
const hour = new Date(T * 1000).toISOString().slice(0, 13);

function setup(over: { ledger?: (recs: any[]) => void; chain?: (txs: Record<string, TxSummary>) => void; roots?: (r: any[]) => void; limitSigs?: string[]; treasury?: Record<string, string | undefined>; sigsBy?: Record<string, string[]> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "harbor-onchain-"));
  const store = new DeskStore(dir);
  const recs: any[] = [
    { sliceId: "a", t: T, action: "SKIP", evidenceHash: "e1", memo: { signature: "s1", cluster: "devnet", text: "harbor:v1|m=abcd1234|s=a|a=SKIP|e=e1" } },
    { sliceId: "b", t: T + 900, action: "BUY", evidenceHash: "e2", fill: { spentUsd: 1, burned: 400 }, memo: { signature: "s2", cluster: "devnet", text: "harbor:v1|m=abcd1234|s=b|a=BUY|usd=1.00|e=e2" } },
    { sliceId: "c", t: T + 1500, action: "WAIT", evidenceHash: "e3" },
  ];
  const roots = [{ hour, root: "R", decisions: 3, signature: "s3" }];
  over.roots?.(roots);
  const tx = (memo: string, blockTime: number, extra: Partial<TxSummary> = {}): TxSummary => ({
    err: null, blockTime, signers: ["PAYER", "EXEC"], memos: [memo], accounts: ["EXEC"], programs: ["MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"], tokenDeltas: [], ...extra,
  });
  const txs: Record<string, TxSummary> = {
    s1: tx(recs[0].memo.text, T + 5),
    s2: tx(recs[1].memo.text, T + 905, {
      accounts: ["EXEC", "LIMIT"],
      programs: [SQUADS, "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"],
      tokenDeltas: [{ owner: "VAULT", mint: "USDC", delta: -1 }, { owner: "POOL", mint: "USDC", delta: 1 }, { owner: "POOL", mint: "TOK", delta: -400 }],
    }),
    s3: tx(`harbor:v1|m=abcd1234|root|h=${hour}|n=3|r=R`, T + 1600),
  };
  over.chain?.(txs);
  // The ledger is edited after the chain is built from it, as a tamperer would.
  over.ledger?.(recs);
  writeFileSync(store.ledgerPath, recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return checkOnchain(store, { ...treasury, ...over.treasury } as any, roots, "abcd1234", SQUADS, async (s) => txs[s] ?? null, async (a) => over.sigsBy?.[a] ?? (a === "LIMIT" ? (over.limitSigs ?? ["s2"]) : []));
}

describe("verify --onchain", () => {
  it("passes a ledger whose memos and root all landed as recorded, and discloses the decision without a memo", async () => {
    const o = await setup();
    expect(o.problems).toEqual([]);
    expect([o.memosOk, o.memosChecked, o.rootsOk, o.rootsChecked, o.amountsChecked, o.limitSpends]).toEqual([2, 2, 1, 1, 1, 1]);
    expect(o.unmemoed).toEqual(["c"]);
  });
  it("catches a ledger memo edited after it was sent", async () => {
    const o = await setup({ ledger: (r) => (r[0].memo.text = r[0].memo.text.replace("SKIP", "BUY")) });
    expect(o.problems.join()).toMatch(/a: no memo with exactly/);
  });
  it("catches a memo someone else signed", async () => {
    const o = await setup({ chain: (t) => (t.s1.signers = ["PAYER", "SOMEONE"]) });
    expect(o.problems.join()).toMatch(/a: not signed by the treasury's executor/);
  });
  it("catches a ledger backfilled long after the decision it claims", async () => {
    const o = await setup({ chain: (t) => (t.s1.blockTime = T + 7200) });
    expect(o.problems.join()).toMatch(/a: landed at/);
  });
  it("catches a BUY that never went through the Squads spending limit", async () => {
    const o = await setup({ chain: (t) => (t.s2.programs = ["MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"]) });
    expect(o.problems.join()).toMatch(/b: a BUY that did not go through/);
  });
  it("catches a BUY whose onchain amounts differ from the ledger", async () => {
    expect((await setup({ ledger: (r) => (r[1].fill.spentUsd = 1.5) })).problems.join()).toMatch(/b: memo usd=1.00/);
    expect((await setup({ chain: (t) => (t.s2.tokenDeltas[0].delta = -2) })).problems.join()).toMatch(/b: vault paid 2 USDC onchain/);
    expect((await setup({ ledger: (r) => (r[1].fill.burned = 500) })).problems.join()).toMatch(/b: pool burned 400 onchain, the ledger says 500/);
  });
  it("catches a spend through the limit that the ledger left out", async () => {
    const o = await setup({
      limitSigs: ["s2", "hidden"],
      chain: (t) => (t.hidden = { ...t.s2, memos: [], tokenDeltas: [{ owner: "VAULT", mint: "USDC", delta: -5 }] }),
    });
    expect(o.problems.join()).toMatch(/spend hidden… took 5 USDC from the vault but is not a BUY in the ledger/);
  });
  it("finds a spend that bypassed this limit, through the vault's USDC account", async () => {
    const o = await setup({
      treasury: { vaultUsdc: "VAULT_USDC" },
      sigsBy: { LIMIT: ["s2"], VAULT_USDC: ["s2", "other"] },
      chain: (t) => (t.other = { ...t.s2, accounts: ["EXEC", "LIMIT2"], memos: [], tokenDeltas: [{ owner: "VAULT", mint: "USDC", delta: -7 }] }),
    });
    expect(o.problems.join()).toMatch(/spend other… took 7 USDC from the vault but is not a BUY in the ledger/);
  });
  it("fails a BUY whose amounts it can't check, instead of passing it", async () => {
    expect((await setup({ treasury: { vault: undefined } })).problems.join()).toMatch(/b: treasury.json lacks the vault, pool or mints/);
  });
  it("catches failed and missing transactions", async () => {
    const o = await setup({ chain: (t) => ((t.s1.err = { InstructionError: [0, "x"] }), delete t.s2) });
    expect(o.problems.join()).toMatch(/a: transaction failed onchain/);
    expect(o.problems.join()).toMatch(/b: transaction s2… not found/);
  });
  it("catches a root whose memo does not match, or that landed before the decisions it covers", async () => {
    expect((await setup({ roots: (r) => (r[0].root = "OTHER") })).problems.join()).toMatch(/root .*: no memo with exactly/);
    expect((await setup({ chain: (t) => (t.s3.blockTime = T + 100) })).problems.join()).toMatch(/root .*: landed at/);
  });
});

describe("verify --onchain, a desk that settles through the burner", () => {
  const BURNER_ID = "HkgMWJrWGePRBj5Jb4NJHSVDYErpMeinA6ubwsdYstNs";
  const AUTH = "HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC";
  // The burner's slice: the vault pays the burner, the DAMM v2 pool pays out tokens, the burner burns them all.
  const burnerTx = (t: Record<string, TxSummary>) => {
    t.s2.programs = [SQUADS, BURNER_ID, "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG", "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"];
    t.s2.tokenDeltas = [{ owner: "VAULT", mint: "USDC", delta: -1 }, { owner: AUTH, mint: "USDC", delta: 1 }, { owner: AUTH, mint: "TOK", delta: -400 }];
    t.s2.logs = ["Program log: harbor-burner: in=1000000 bought=400000000 burned=400000000"];
  };
  const asBurner = { settlement: "burner", venueProgram: BURNER_ID };
  it("passes a BUY the burner bought from the pool and burned in full", async () => {
    const o = await setup({ treasury: asBurner, chain: burnerTx });
    expect(o.problems).toEqual([]);
    expect(o.amountsChecked).toBe(1);
  });
  it("catches a BUY that skipped the burner, a pool payout unlike the ledger, tokens kept, or a partial burn", async () => {
    const run = (f: (t: Record<string, TxSummary>) => void, ledger?: (r: any[]) => void) =>
      setup({ treasury: asBurner, chain: (t) => (burnerTx(t), f(t)), ledger }).then((o) => o.problems.join());
    expect(await run((t) => (t.s2.programs = [SQUADS]))).toMatch(/b: a BUY that did not invoke the burner/);
    expect(await run(() => {}, (r) => (r[1].fill.burned = 500))).toMatch(/b: the pool paid out 400 tokens onchain, the ledger says 500 burned/);
    expect(await run((t) => t.s2.tokenDeltas.push({ owner: "POOL", mint: "TOK", delta: 3 }))).toMatch(/b: the burner kept 3 tokens/);
    expect(await run((t) => (t.s2.logs = ["Program log: harbor-burner: in=1000000 bought=400000000 burned=399000000"]))).toMatch(/b: the burner bought 400000000 and burned 399000000/);
    expect(await run((t) => (t.s2.logs = []))).toMatch(/b: no burner log/);
  });
});

describe("the spending limit as the chain holds it", () => {
  const t = { chain: "devnet", executor: "EXEC", spendingLimit: "SL", venuePool: "POOL", mockUsdcMint: "USDC", multisig: "MS" };
  const good = { multisig: "MS", mint: "USDC", amountAtomic: 30_000_000n, periodDay: true, members: ["EXEC"], destinations: ["POOL"] };
  it("accepts the limit the mandate describes", () => {
    expect(checkLimitAccount(good, t, 30)).toEqual([]);
  });
  it("catches a larger cap, another member, an open destination, another mint or multisig", () => {
    expect(checkLimitAccount({ ...good, amountAtomic: 300_000_000n }, t, 30)[0]).toMatch(/amount 300000000 ≠ the mandate's hard cap 30000000/);
    expect(checkLimitAccount({ ...good, members: ["EXEC", "THIEF"] }, t, 30)[0]).toMatch(/members/);
    expect(checkLimitAccount({ ...good, destinations: [] }, t, 30)[0]).toMatch(/destinations \(any\)/);
    expect(checkLimitAccount({ ...good, mint: "OTHER" }, t, 30)[0]).toMatch(/mint OTHER/);
    expect(checkLimitAccount({ ...good, multisig: "OTHER" }, t, 30)[0]).toMatch(/multisig OTHER/);
    expect(checkLimitAccount(null, t, 30)[0]).toMatch(/not found/);
  });
});
