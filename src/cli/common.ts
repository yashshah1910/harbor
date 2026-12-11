import "dotenv/config";
import { readFileSync, existsSync } from "node:fs";
import { demoMandate, validateMandate, type Mandate } from "../core/mandate.js";
import type { Decision } from "../core/decide.js";
import { GeckoClient } from "../data/gecko.js";

/** Display names (the stored rule names are part of each decision's hashed evidence, so they stay as recorded). */
const RULE_LABEL: Record<string, string> = { R0: "data freshness", R1: "LP pull", R2: "concentrated volume", R3: "price spike", R4: "quote gap", R5: "token safety", R6: "slippage ceiling", PX: "premium over 7d VWAP" };

export function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  return def;
}
export function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

export function loadMandate(): Mandate {
  const path = arg("mandate", existsSync("mandate.json") ? "mandate.json" : undefined);
  const m: Mandate = path ? JSON.parse(readFileSync(path, "utf8")) : demoMandate();
  const problems = validateMandate(m);
  if (problems.length) throw new Error(`invalid mandate: ${problems.join("; ")}`);
  return m;
}

export function gecko(): GeckoClient {
  return GeckoClient.fromEnv(process.env, { log: (s) => console.error(dim(s)) });
}

/** Snaps a time to the start of its slot (the decision grid). */
export function slotTime(t: number, slotMinutes: number): number {
  return Math.floor(t / (slotMinutes * 60)) * slotMinutes * 60;
}

const tty = process.stdout.isTTY;
const c = (code: number) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
export const dim = c(2);
export const bold = c(1);
export const green = c(32);
export const red = c(31);
export const yellow = c(33);
export const cyan = c(36);

export function usd(x: number): string {
  if (!Number.isFinite(x)) return "n/a";
  if (Math.abs(x) >= 1e6) return `$${(x / 1e6).toFixed(2)}M`;
  if (Math.abs(x) >= 1e4) return `$${(x / 1e3).toFixed(1)}k`;
  return `$${x.toFixed(2)}`;
}

export function printDecision(d: Decision) {
  const col = d.action === "BUY" ? green : d.action === "WAIT" ? yellow : red;
  console.log(`${bold(d.sliceId)}  ${col(bold(d.action))}  ${d.reason}`);
  for (const r of d.rules) {
    const s = r.status === "PASS" ? green("PASS ") : r.status === "SKIP" ? red("SKIP ") : r.status === "PAUSE" ? red("PAUSE") : yellow(r.status.padEnd(5));
    console.log(`  ${s} ${r.rule.padEnd(2)} ${(RULE_LABEL[r.rule] ?? r.name).padEnd(26)} ${dim(r.reason)}`);
  }
  if (d.sizing) {
    const s = d.sizing;
    const order: [string, number][] = Object.entries(s.terms) as [string, number][];
    const chain = order.map(([k, v]) => `${k === s.binding ? bold(k) : k} ${usd(v)}`).join(dim(" · "));
    console.log(`  ${dim("sizing")} ${chain}`);
    console.log(
      `  ${dim("schedule")} base ${usd(s.schedule.base)} × m(π) ${s.schedule.multiplier.toFixed(2)} + backlog ${usd(s.schedule.backlog)}/${s.schedule.slotsLeft} slots → ${s.belowMin ? `${usd(s.raw)} planned, below the ${usd(s.minSlice)} minimum: ${bold("no slice")}` : bold(usd(s.size))}`,
    );
  }
}
