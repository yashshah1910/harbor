// Re-derives every decision in a desk ledger from its stored CoinGecko inputs (the parsed responses: every
// candle, trade, pool and token field the desk used, plus each raw response's sha256):
//   1. rebuilds the market view from the raw evidence file (and checks the file's hash),
//   2. re-runs the deterministic policy (decide + R4 with the stored quote),
//   3. checks the action, slice size, fill and evidence hash match what the desk recorded and memo'd,
//   4. re-derives the context the desk carried between decisions instead of trusting it: the day ledger
//      (budget, carry, spent = sum of earlier fills), cooldown/pause state (from earlier decisions), and
//      the liquidity history R1 used (only reserve snapshots from earlier recorded decisions),
//   5. checks each hour's Merkle root over the decisions, refusals included.
// What it cannot check offline: that the memos landed onchain. On devnet each memo has an explorer link;
// a local (LiteSVM) chain lives only as long as the desk process.
//   npm run verify -- --state state/desk-local
import { existsSync, readFileSync } from "node:fs";
import type { Mandate } from "../core/mandate.js";
import { DeskStore } from "../desk/store.js";
import { verifyStore } from "../desk/verify.js";
import { arg, bold, dim, green, loadMandate, red } from "./common.js";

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
