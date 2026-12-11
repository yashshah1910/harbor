// Re-derives every decision in a desk ledger from its stored CoinGecko inputs (the parsed responses: every
// candle, trade, pool and token field the desk used, plus each raw response's sha256):
//   1. rebuilds the market view from the raw evidence file (and checks the file's hash),
//   2. re-runs the deterministic policy (decide + R4 with the stored quote),
//   3. checks the action, slice size, fill and evidence hash match what the desk recorded and memo'd,
//   4. re-derives the context the desk carried between decisions instead of trusting it: the day ledger
//      (budget, carry, spent = sum of earlier fills), cooldown/pause state (from earlier decisions), and
//      the liquidity history R1 used (only reserve snapshots from earlier recorded decisions),
//   5. checks each hour's Merkle root over the decisions, refusals included.
// What it cannot check offline: that the memos landed onchain. For a devnet ledger, --onchain fetches every
// memo and hourly root from devnet and checks each is a successful transaction signed by the treasury's
// executor, with exactly the ledger's memo text, landed close to its decision; a BUY must also have gone
// through the Squads spending limit. A local (LiteSVM) chain lives only as long as the desk process.
// --market checks the stored inputs themselves against sources the operator doesn't control: each decision's
// settled 1-minute candles re-fetched from CoinGecko, and every stored trade's signature on Solana mainnet.
//   npm run verify -- --state state/desk-local
//   npm run verify -- --state examples/desk-pump --market
//   npm run verify -- --state examples/desk-devnet --onchain
import { existsSync, readFileSync } from "node:fs";
import type { Mandate } from "../core/mandate.js";
import { DeskStore } from "../desk/store.js";
import { verifyStore } from "../desk/verify.js";
import { checkLimitAccount, checkOnchain, type TokenDelta, type TxSummary } from "../desk/onchain.js";
import * as multisig from "@sqds/multisig";
import { checkMarket } from "../desk/market-check.js";
import { fetchCandles } from "../data/market.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { mandateHash } from "../core/mandate.js";
import { MEMO_PROGRAM_ID, SQUADS_PROGRAM_ID, rateLimited } from "../chain/chain.js";
import { poolPda } from "../chain/venue.js";
import { Connection, PublicKey } from "@solana/web3.js";
import { arg, bold, dim, flag, gecko, green, loadMandate, red, yellow } from "./common.js";

const dir = arg("state", "state/desk-local")!;
if (!existsSync(dir)) throw new Error(`${dir} not found`);
// A state folder carries the mandate it ran under (written by the desk), so verifying it doesn't depend on
// whatever mandate.json is in the current directory. --mandate still overrides.
const m = !arg("mandate") && existsSync(`${dir}/mandate.json`) ? (JSON.parse(readFileSync(`${dir}/mandate.json`, "utf8")) as Mandate) : loadMandate();
const treasuryFile = existsSync(`${dir}/treasury.json`) ? JSON.parse(readFileSync(`${dir}/treasury.json`, "utf8")) : null;
const v = verifyStore(m, new DeskStore(dir), { limitLastReset: treasuryFile?.limit?.lastReset || undefined });
console.log(bold(`verify ${dir}: ${v.ok}/${v.total} decisions re-derived from the stored CoinGecko inputs`));
console.log(dim(`  actions: ${Object.entries(v.counts).map(([k, n]) => `${k} ${n}`).join(", ")} · hourly roots ${v.rootsOk}/${v.rootsChecked}`));
const testTokens = treasuryFile?.chain && treasuryFile.chain !== "mainnet" ? "test " : "";
console.log(dim(`  spent $${v.spentUsd.toFixed(2)} · burned ${v.burned.toFixed(2)} ${testTokens}${m.token.symbol} · ${v.memos} decisions memo'd · ${v.capChecks} cap readings chained to the one before`));
if (v.problems.length) {
  for (const p of v.problems.slice(0, 20)) console.log(red(`  ✗ ${p}`));
  process.exit(1);
}
console.log(green("  ✓ every decision, the context carried between them, and every hourly root re-derive"));
if (v.unmemoed.length)
  console.log(yellow(`  ${v.unmemoed.length} decision(s) have no onchain memo (a send failed, or it was left out; their hourly root still commits them): ${v.unmemoed.slice(0, 12).join(", ")}${v.unmemoed.length > 12 ? ", …" : ""}`));
if (v.missingSlots.length)
  console.log(dim(`  ${v.missingSlots.length} slot(s) between the first and last decision have no decision (desk down or a tick ran long; a dropped decision would show here): ${v.missingSlots.slice(0, 12).join(", ")}${v.missingSlots.length > 12 ? ", …" : ""}`));
else console.log(dim("  no slot is missing between the first and last decision"));
if (v.openHour)
  console.log(dim(`  (hour ${v.openHour.hour} is still open: its last ${v.openHour.uncovered} decision(s) are re-derived above but not yet under a root, which the desk commits when the hour ends or it stops)`));

type Bal = { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string; decimals: number } };
function tokenDeltas(pre: Bal[], post: Bal[]): TokenDelta[] {
  const key = (b: Bal) => b.accountIndex;
  const out = new Map<number, TokenDelta>();
  for (const b of post) out.set(key(b), { owner: b.owner ?? "", mint: b.mint, delta: Number(b.uiTokenAmount.amount) / 10 ** b.uiTokenAmount.decimals });
  for (const b of pre) {
    const d = out.get(key(b)) ?? { owner: b.owner ?? "", mint: b.mint, delta: 0 };
    d.delta -= Number(b.uiTokenAmount.amount) / 10 ** b.uiTokenAmount.decimals;
    out.set(key(b), d);
  }
  return [...out.values()];
}

if (flag("onchain")) {
  const treasury = existsSync(`${dir}/treasury.json`) ? JSON.parse(readFileSync(`${dir}/treasury.json`, "utf8")) : null;
  if (treasury?.chain !== "devnet") {
    console.log(dim(`  --onchain: ${dir} ran on ${treasury?.chain ?? "no chain"}, which cannot be re-read; only devnet ledgers can`));
  } else {
    const conn = rateLimited(new Connection(process.env.SOLANA_DEVNET_RPC || "https://api.devnet.solana.com", "confirmed"));
    const fetchTx = async (sig: string): Promise<TxSummary | null> => {
      const tx = await conn.getParsedTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
      if (!tx) return null;
      const ixs = [...tx.transaction.message.instructions, ...(tx.meta?.innerInstructions ?? []).flatMap((i) => i.instructions)];
      return {
        err: tx.meta?.err ?? null,
        blockTime: tx.blockTime ?? null,
        signers: tx.transaction.message.accountKeys.filter((k) => k.signer).map((k) => k.pubkey.toBase58()),
        memos: ixs.filter((i) => i.programId.equals(MEMO_PROGRAM_ID) && "parsed" in i).map((i) => String((i as any).parsed)),
        accounts: tx.transaction.message.accountKeys.map((k) => k.pubkey.toBase58()),
        programs: ixs.map((i) => i.programId.toBase58()),
        tokenDeltas: tokenDeltas(tx.meta?.preTokenBalances ?? [], tx.meta?.postTokenBalances ?? []),
        logs: tx.meta?.logMessages ?? [],
      };
    };
    // Every signature that touched an address, paged (the RPC returns at most 1,000 at a time).
    const listSignatures = async (addr: string): Promise<string[]> => {
      const all: string[] = [];
      let before: string | undefined;
      for (;;) {
        const page = await conn.getSignaturesForAddress(new PublicKey(addr), { before, limit: 1000 }, "confirmed");
        all.push(...page.map((p) => p.signature));
        if (page.length < 1000) return all;
        before = page[page.length - 1].signature;
      }
    };
    // The pool PDA follows from the two mints, for treasury files written before it was recorded.
    if (!treasury.venuePool && treasury.mockUsdcMint && treasury.mockTokenMint)
      treasury.venuePool = poolPda(new PublicKey(treasury.mockUsdcMint), new PublicKey(treasury.mockTokenMint)).toBase58();
    // Every USDC movement out of the vault touches its token account, whichever limit or proposal moved it.
    if (treasury.vault && treasury.mockUsdcMint)
      treasury.vaultUsdc = getAssociatedTokenAddressSync(new PublicKey(treasury.mockUsdcMint), new PublicKey(treasury.vault), true).toBase58();
    const rootsPath = `${dir}/roots.json`;
    const roots = existsSync(rootsPath) ? JSON.parse(readFileSync(rootsPath, "utf8")) : [];
    const slInfo = await conn.getAccountInfo(new PublicKey(treasury.spendingLimit), "confirmed");
    const sl = slInfo ? multisig.accounts.SpendingLimit.fromAccountInfo(slInfo)[0] : null;
    const limitProblems = checkLimitAccount(
      sl && {
        multisig: sl.multisig.toBase58(),
        mint: sl.mint.toBase58(),
        amountAtomic: BigInt(sl.amount.toString()),
        periodDay: sl.period === multisig.types.Period.Day,
        members: sl.members.map((k) => k.toBase58()),
        destinations: sl.destinations.map((k) => k.toBase58()),
      },
      treasury,
      m.hardCapUsd,
    );
    console.log(bold("spending limit (read from devnet, not from treasury.json)"));
    if (limitProblems.length) {
      for (const p of limitProblems) console.log(red(`  ✗ ${p}`));
      process.exit(1);
    }
    console.log(green(`  ✓ $${m.hardCapUsd} a day of the ledger's USDC, usable by the executor alone, payable to the ${treasury.settlement === "burner" ? "burner" : "venue"} alone`));
    const o = await checkOnchain(new DeskStore(dir), treasury, roots, mandateHash(m).slice(0, 8), SQUADS_PROGRAM_ID.toBase58(), fetchTx, listSignatures);
    console.log(bold(`onchain (devnet): ${o.memosOk}/${o.memosChecked} decision memos and ${o.rootsOk}/${o.rootsChecked} hourly roots found as recorded`));
    console.log(dim(treasury.settlement === "burner"
      ? `  ${o.amountsChecked} buy(s): USDC out of the vault and tokens out of the DAMM v2 pool match the ledger to the atomic unit, and the burner burned every token it bought`
      : `  ${o.amountsChecked} buy(s): USDC out of the vault and tokens burned by the pool match the ledger to the atomic unit`));
    console.log(dim(`  ${o.limitTxs} transactions touched the spending limit or the vault's USDC account; ${o.limitSpends} took USDC from the vault, and each is a BUY in the ledger`));
    console.log(dim(`  executor ${treasury.executor} · spending limit ${treasury.spendingLimit}`));
    if (o.unmemoed.length) console.log(dim(`  ${o.unmemoed.length} decision(s) have no memo (the memo transaction failed): ${o.unmemoed.join(", ")}`));
    if (o.problems.length) {
      for (const p of o.problems.slice(0, 20)) console.log(red(`  ✗ ${p}`));
      process.exit(1);
    }
    console.log(green("  ✓ each is a successful transaction signed by the executor, with the ledger's exact memo, landed when the ledger says"));
  }
}

if (flag("market")) {
  const g = gecko();
  const mainnetRpc = process.env.SOLANA_MAINNET_RPC || "https://api.mainnet-beta.solana.com";
  const main = rateLimited(new Connection(mainnetRpc, "confirmed"));
  const r = await checkMarket(new DeskStore(dir), {
    fetchCandles: async (pool, series, before) =>
      (await fetchCandles(g, pool, series === "h1" ? "hour" : "minute", series === "m15" ? 15 : 1, { before })).candles,
    sigsExist: async (sigs) => (await main.getSignatureStatuses(sigs, { searchTransactionHistory: true })).value.map((v) => v != null),
    // Straight to JSON-RPC: mainnet carries version-1 transactions, which web3.js 1.x can't decode.
    txInfo: async (sig) => {
      for (let attempt = 0; attempt < 6; attempt++) {
        const res = await fetch(mainnetRpc, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }] }),
        });
        if (res.status === 429) {
          await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
          continue;
        }
        const j = (await res.json()) as any;
        const tx = j.result;
        if (!tx) return null;
        const keys: string[] = (tx.transaction.message.accountKeys ?? []).map((k: any) => (typeof k === "string" ? k : k.pubkey));
        const loaded = tx.meta?.loadedAddresses ?? {};
        return { blockTime: tx.blockTime ?? null, accounts: [...keys, ...(loaded.writable ?? []), ...(loaded.readonly ?? [])] };
      }
      return null;
    },
  });
  console.log(bold(`market: the stored inputs of ${r.decisions} decisions against CoinGecko and Solana mainnet`));
  console.log(dim(`  ${r.candlesCompared} settled candles re-fetched from CoinGecko and compared both ways (1-minute ${r.bySeries.m1}, 15-minute ${r.bySeries.m15}, hourly ${r.bySeries.h1})`));
  console.log(dim(`  ${r.tradesFound}/${r.trades} stored trades found on mainnet by signature; ${r.tradesTimed} checked in full (block time and wallet)`));
  if (r.problems.length) {
    for (const p of r.problems.slice(0, 20)) console.log(red(`  ✗ ${p}`));
    process.exit(1);
  }
  console.log(green("  ✓ the stored candles match CoinGecko's and the stored trades exist on mainnet"));
  console.log(dim("  not re-checked: trade sizes and sides, liquidity events, the pool snapshot (see the README's Limits)"));
}
