// Local, append-only storage for the desk: memory (JSON), the decision ledger (JSONL) and raw
// evidence files. Everything lives under state/ (gitignored); `exportDashboard` writes the
// public subset for the web dashboard.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../core/hash.js";
import type { DeskMemory, TickRecord } from "./tick.js";
import type { RawInputs } from "./view.js";

export class DeskStore {
  constructor(readonly dir: string) {
    mkdirSync(join(dir, "evidence"), { recursive: true });
  }
  get memoryPath() {
    return join(this.dir, "memory.json");
  }
  get ledgerPath() {
    return join(this.dir, "ledger.jsonl");
  }
  loadMemory(): DeskMemory | null {
    return existsSync(this.memoryPath) ? JSON.parse(readFileSync(this.memoryPath, "utf8")) : null;
  }
  saveMemory(m: DeskMemory) {
    writeFileSync(this.memoryPath, JSON.stringify(m, null, 1));
  }
  hasSlice(sliceId: string): boolean {
    return this.records().some((r) => r.sliceId === sliceId);
  }
  append(r: TickRecord, raw: RawInputs) {
    writeFileSync(join(this.dir, "evidence", `${r.sliceId}.json`), canonicalJson(raw));
    appendFileSync(this.ledgerPath, JSON.stringify(r) + "\n");
  }
  /** Replaces the last ledger line for a slice (used after the executor adds the fill/memo). */
  update(r: TickRecord) {
    const rows = this.records().map((x) => (x.sliceId === r.sliceId ? r : x));
    writeFileSync(this.ledgerPath, rows.map((x) => JSON.stringify(x)).join("\n") + "\n");
  }
  records(): TickRecord[] {
    if (!existsSync(this.ledgerPath)) return [];
    return readFileSync(this.ledgerPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }
  raw(sliceId: string): RawInputs | null {
    const p = join(this.dir, "evidence", `${sliceId}.json`);
    return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
  }
  evidenceIds(): string[] {
    return readdirSync(join(this.dir, "evidence")).map((f) => f.replace(/\.json$/, ""));
  }
}
