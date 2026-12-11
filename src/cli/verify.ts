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
//   npm run verify -- --state state/desk-local
//   npm run verify -- --state examples/desk-devnet --onchain
import { existsSync, readFileSync } from "node:fs";
import type { Mandate } from "../core/mandate.js";
import { DeskStore } from "../desk/store.js";
import { verifyStore } from "../desk/verify.js";
import { checkOnchain, type TxSummary } from "../desk/onchain.js";
import { mandateHash } from "../core/mandate.js";
import { MEMO_PROGRAM_ID, SQUADS_PROGRAM_ID, rateLimited } from "../chain/chain.js";
import { Connection } from "@solana/web3.js";
import { arg, bold, dim, flag, green, loadMandate, red } from "./common.js";

const dir = arg("state", "state/desk-local")!;
if (!existsSync(dir)) throw new Error(`${dir} not found`);
// A state folder carries the mandate it ran under (written by the desk), so verifying it doesn't depend on
// whatever mandate.json is in the current directory. --mandate still overrides.
const m = !arg("mandate") && existsSync(`${dir}/mandate.json`) ? (JSON.parse(readFileSync(`${dir}/mandate.json`, "utf8")) as Mandate) : loadMandate();
const v = verifyStore(m, new DeskStore(dir));
console.log(bold(`verify ${dir}: ${v.ok}/${v.total} decisions re-derived from the stored CoinGecko inputs`));
console.log(dim(`  actions: ${Object.entries(v.counts).map(([k, n]) => `${k} ${n}`).join(", ")} · hourly roots ${v.rootsOk}/${v.rootsChecked}`));
console.log(dim(`  spent $${v.spentUsd.toFixed(2)} · burned ${v.burned.toFixed(2)} ${m.token.symbol} · ${v.memos} decisions memo'd`));
if (v.problems.length) {
  for (const p of v.problems.slice(0, 20)) console.log(red(`  ✗ ${p}`));
  process.exit(1);
}
console.log(green("  ✓ every decision, the context carried between them, and every hourly root re-derive"));
if (v.openHour)
  console.log(dim(`  (hour ${v.openHour.hour} is still open: its last ${v.openHour.uncovered} decision(s) are re-derived above but not yet under a root, which the desk commits when the hour ends or it stops)`));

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
      };
    };
    const rootsPath = `${dir}/roots.json`;
    const roots = existsSync(rootsPath) ? JSON.parse(readFileSync(rootsPath, "utf8")) : [];
    const o = await checkOnchain(new DeskStore(dir), treasury, roots, mandateHash(m).slice(0, 8), SQUADS_PROGRAM_ID.toBase58(), fetchTx);
    console.log(bold(`onchain (devnet): ${o.memosOk}/${o.memosChecked} decision memos and ${o.rootsOk}/${o.rootsChecked} hourly roots found as recorded`));
    console.log(dim(`  executor ${treasury.executor} · spending limit ${treasury.spendingLimit}`));
    if (o.unmemoed.length) console.log(dim(`  ${o.unmemoed.length} decision(s) have no memo (the memo transaction failed): ${o.unmemoed.join(", ")}`));
    if (o.problems.length) {
      for (const p of o.problems.slice(0, 20)) console.log(red(`  ✗ ${p}`));
      process.exit(1);
    }
    console.log(green("  ✓ each is a successful transaction signed by the executor, with the ledger's exact memo, landed when the ledger says"));
  }
}
