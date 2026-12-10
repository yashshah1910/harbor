// Re-derives every decision in a desk ledger from its stored raw CoinGecko inputs:
//   1. rebuilds the market view from the raw evidence file (and checks the file's hash),
//   2. re-runs the deterministic policy (decide + R4 with the stored quote),
//   3. checks the action, slice size and evidence hash match what the desk recorded and memo'd,
//   4. checks each hour's Merkle root over the decisions, refusals included.
//   npm run verify -- --state state/desk-local
import { existsSync, readFileSync } from "node:fs";
import { applyQuote, decide, evidenceHash, type DecisionInput } from "../core/decide.js";
import { canonicalJson, merkleRoot, sha256Hex } from "../core/hash.js";
import { mandateHash } from "../core/mandate.js";
import { DeskStore } from "../desk/store.js";
import { assembleView } from "../desk/view.js";
import { arg, bold, dim, green, loadMandate, red } from "./common.js";

const m = loadMandate();
const dir = arg("state", "state/desk-local")!;
if (!existsSync(dir)) throw new Error(`${dir} not found`);
const store = new DeskStore(dir);
const recs = store.records();
let ok = 0;
const problems: string[] = [];
for (const r of recs) {
  const raw = store.raw(r.sliceId);
  const fail = (s: string) => problems.push(`${r.sliceId}: ${s}`);
  if (!raw) {
    fail("raw evidence missing");
    continue;
  }
  if (sha256Hex(canonicalJson(raw)) !== r.rawHash) {
    fail("raw evidence file does not match its recorded hash");
    continue;
  }
  if (!r.ctx) {
    fail("record has no decision context (older format)");
    continue;
  }
  const { view, market } = assembleView(raw, m);
  const input: DecisionInput = { mandate: m, t: r.t, view, market, ...r.ctx };
  let d = decide(input);
  if (r.quote) d = applyQuote(d, m, market.yEff, view.price, Number(r.quote.outAmount) / 10 ** m.token.decimals, r.quote.route);
  const recorded = r.decision;
  if (d.action !== recorded.action) fail(`action ${d.action} ≠ recorded ${recorded.action}`);
  if ((d.sizing?.size ?? 0) !== (recorded.sizing?.size ?? 0)) fail(`size ${d.sizing?.size} ≠ recorded ${recorded.sizing?.size}`);
  const eh = evidenceHash(input, d);
  if (eh !== r.evidenceHash) fail("evidence hash does not re-derive");
  if (r.memo && !r.memo.text.includes(r.evidenceHash)) fail("memo does not carry the evidence hash");
  if (d.mandateHash !== mandateHash(m)) fail("decided under a different mandate");
  if (!problems.some((p) => p.startsWith(r.sliceId))) ok++;
}

// Hourly Merkle roots.
let rootsOk = 0;
let rootsChecked = 0;
if (existsSync(`${dir}/roots.json`)) {
  const roots: { hour: string; root: string; decisions: number }[] = JSON.parse(readFileSync(`${dir}/roots.json`, "utf8"));
  for (const h of roots) {
    const leaves = recs.filter((r) => new Date(r.t * 1000).toISOString().slice(0, 13) === h.hour).map((r) => r.evidenceHash);
    rootsChecked++;
    if (merkleRoot(leaves) === h.root && leaves.length === h.decisions) rootsOk++;
    else problems.push(`hour ${h.hour}: Merkle root does not match the ledger`);
  }
}

const counts = recs.reduce<Record<string, number>>((a, r) => ((a[r.action] = (a[r.action] ?? 0) + 1), a), {});
console.log(bold(`verify ${dir}: ${ok}/${recs.length} decisions re-derived from raw CoinGecko inputs`));
console.log(dim(`  actions: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ")} · hourly roots ${rootsOk}/${rootsChecked}`));
const spent = recs.reduce((a, r) => a + (r.fill?.spentUsd ?? 0), 0);
const burned = recs.reduce((a, r) => a + (r.fill?.burned ?? 0), 0);
console.log(dim(`  spent $${spent.toFixed(2)} · burned ${burned.toFixed(2)} ${m.token.symbol} · ${recs.filter((r) => r.memo).length} decisions memo'd onchain`));
if (problems.length) {
  for (const p of problems.slice(0, 20)) console.log(red(`  ✗ ${p}`));
  process.exit(1);
}
console.log(green("  ✓ every decision and every hourly root re-derives"));
