// End to end without the network: a mocked CoinGecko serves recorded responses, the desk makes three
// decisions into a temporary store, verify re-derives them, and then catches each kind of tampering.
import { describe, expect, it, beforeAll } from "vitest";
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoMandate } from "../src/core/mandate.js";
import { GeckoClient } from "../src/data/gecko.js";
import { DeskStore } from "../src/desk/store.js";
import { freshMemory, runTick, type DeskMemory } from "../src/desk/tick.js";
import { verifyStore } from "../src/desk/verify.js";
import { canonicalJson, merkleRoot, sha256Hex } from "../src/core/hash.js";

const fx = (name: string) => JSON.parse(readFileSync(join("test/fixtures", name), "utf8")).data;
const POOL = fx("pool.json");
const OHLCV = fx("ohlcv-m1.json");
const TRADES = fx("trades.json");
const INFO = fx("token-info.json");

const T0 = 1796930926; // the fixtures' fetch time
let clock = T0;

function mockFetch(url: string | URL | Request): Promise<Response> {
  const u = new URL(String(url));
  const body = u.pathname.includes("/ohlcv/")
    ? OHLCV
    : u.pathname.endsWith("/trades")
      ? TRADES
      : u.pathname.endsWith("/info")
        ? INFO
        : u.pathname.endsWith("/liquidity_events")
          ? { data: [], meta: {} }
          : POOL;
  return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
}

const m = demoMandate();
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "harbor-verify-"));
  const store = new DeskStore(dir);
  // Pro tier so the client spaces calls 130 ms apart (the mock answers instantly).
  const g = new GeckoClient({ proKey: "test", fetchImpl: mockFetch as typeof fetch, now: () => clock * 1000 });
  let mem: DeskMemory = freshMemory(m);
  for (let i = 0; i < 3; i++) {
    clock = T0 + i * 900;
    const res = await runTick(m, mem, clock, {
      gecko: g,
      quote: async () => null,
      readCap: async (ledger) => ({ exists: true, remainingUsd: Math.max(0, m.hardCapUsd - ledger.spent) }),
    });
    mem = res.memory;
    store.append(res.record, res.raw);
    store.saveMemory(mem);
  }
}, 60_000);

const ledgerLines = () => readFileSync(join(dir, "ledger.jsonl"), "utf8").split("\n").filter(Boolean);

describe("verify", () => {
  it("re-derives every decision and the context carried between them", () => {
    const v = verifyStore(m, new DeskStore(dir));
    expect(v.total).toBe(3);
    expect(v.problems).toEqual([]);
    expect(v.ok).toBe(3);
  });

  it("accepts an hour committed twice (a restart mid-hour) and rejects a root that doesn't match", () => {
    const leaves = ledgerLines().map((l) => JSON.parse(l).evidenceHash);
    const hour = new Date(T0 * 1000).toISOString().slice(0, 13);
    const roots = [
      { hour, root: merkleRoot(leaves.slice(0, 1)), decisions: 1, signature: null },
      { hour, root: merkleRoot(leaves), decisions: 3, signature: null },
    ];
    writeFileSync(join(dir, "roots.json"), JSON.stringify(roots));
    let v = verifyStore(m, new DeskStore(dir));
    expect([v.rootsOk, v.rootsChecked, v.problems.length]).toEqual([2, 2, 0]);
    writeFileSync(join(dir, "roots.json"), JSON.stringify([{ ...roots[1], root: merkleRoot(leaves.slice(1)) }]));
    v = verifyStore(m, new DeskStore(dir));
    expect(v.problems.some((p) => /Merkle root/.test(p))).toBe(true);
    unlinkSync(join(dir, "roots.json"));
  });

  it("flags decisions in a closed hour that no committed root covers", () => {
    const lines = ledgerLines();
    const leaves = lines.map((l) => JSON.parse(l).evidenceHash);
    const hour = new Date(T0 * 1000).toISOString().slice(0, 13);
    // Only the first decision of the hour was committed; a later record (next hour) closes the hour.
    writeFileSync(join(dir, "roots.json"), JSON.stringify([{ hour, root: merkleRoot(leaves.slice(0, 1)), decisions: 1, signature: null }]));
    const later = { ...JSON.parse(lines[2]), sliceId: "later", t: T0 + 3 * 3600 };
    writeFileSync(join(dir, "ledger.jsonl"), [...lines, JSON.stringify(later)].join("\n") + "\n");
    const v = verifyStore(m, new DeskStore(dir));
    expect(v.problems.some((p) => p.includes(`hour ${hour}: 2 decision(s) not covered`))).toBe(true);
    writeFileSync(join(dir, "ledger.jsonl"), lines.join("\n") + "\n");
    unlinkSync(join(dir, "roots.json"));
  });

  it("catches a doctored day ledger (spent rewritten) in the stored context", () => {
    const lines = ledgerLines();
    const rec = JSON.parse(lines[1]);
    rec.ctx.ledger.spent += 5;
    writeFileSync(join(dir, "ledger.jsonl"), [lines[0], JSON.stringify(rec), lines[2]].join("\n") + "\n");
    const v = verifyStore(m, new DeskStore(dir));
    expect(v.problems.some((p) => /day ledger/.test(p))).toBe(true);
    writeFileSync(join(dir, "ledger.jsonl"), lines.join("\n") + "\n");
  });

  it("catches a forged liquidity snapshot and an edited evidence file", () => {
    const lines = ledgerLines();
    const rec = JSON.parse(lines[2]);
    const path = join(dir, "evidence", `${rec.sliceId}.json`);
    const original = readFileSync(path, "utf8");
    const raw = JSON.parse(original);
    raw.prevL.push({ t: T0 - 3000, L: 123 });
    writeFileSync(path, JSON.stringify(raw));
    expect(verifyStore(m, new DeskStore(dir)).problems.some((p) => /does not match its recorded hash/.test(p))).toBe(true);
    // An attacker who also rewrites the recorded hash is still caught: that snapshot never came from a decision.
    rec.rawHash = sha256Hex(canonicalJson(raw));
    writeFileSync(join(dir, "ledger.jsonl"), [lines[0], lines[1], JSON.stringify(rec)].join("\n") + "\n");
    expect(verifyStore(m, new DeskStore(dir)).problems.some((p) => /did not come from an earlier recorded decision/.test(p))).toBe(true);
    writeFileSync(path, original);
    writeFileSync(join(dir, "ledger.jsonl"), lines.join("\n") + "\n");
    expect(verifyStore(m, new DeskStore(dir)).problems).toEqual([]);
  });

  it("chains each cap reading to the one before within a Squads period, and catches one that doesn't follow", () => {
    expect(verifyStore(m, new DeskStore(dir), { limitLastReset: T0 }).capChecks).toBe(2);
    expect(verifyStore(m, new DeskStore(dir), { limitLastReset: T0 }).problems).toEqual([]);
    const lines = ledgerLines();
    const rec = JSON.parse(lines[2]);
    rec.ctx.onchain.remainingUsd -= 4; // as if 4 USDC left through the limit without a ledger entry
    writeFileSync(join(dir, "ledger.jsonl"), [lines[0], lines[1], JSON.stringify(rec)].join("\n") + "\n");
    expect(verifyStore(m, new DeskStore(dir), { limitLastReset: T0 }).problems.some((p) => /cap reading 26 ≠ 30/.test(p))).toBe(true);
    // A new Squads period may start the cap over: no chain across the boundary.
    expect(verifyStore(m, new DeskStore(dir), { limitLastReset: T0 + 1000 - 86400 }).problems.some((p) => /cap reading/.test(p))).toBe(false);
    writeFileSync(join(dir, "ledger.jsonl"), lines.join("\n") + "\n");
  });

  it("lists every slot with no decision, so a dropped decision can't go unnoticed", () => {
    expect(verifyStore(m, new DeskStore(dir)).missingSlots).toEqual([]);
    const lines = ledgerLines();
    writeFileSync(join(dir, "ledger.jsonl"), [lines[0], lines[2]].join("\n") + "\n");
    expect(verifyStore(m, new DeskStore(dir)).missingSlots).toEqual([JSON.parse(lines[1]).sliceId.split("-").slice(1).join("-")]);
    writeFileSync(join(dir, "ledger.jsonl"), lines.join("\n") + "\n");
  });

  it("lists decisions left without a memo in a run that memos", () => {
    const lines = ledgerLines();
    const recs = lines.map((l) => JSON.parse(l));
    const memoed = recs.map((r, i) => (i === 1 ? r : { ...r, memo: r.memo ?? { signature: "local:x", cluster: "local", text: `harbor:v1|${r.evidenceHash}` } }));
    delete memoed[1].memo;
    writeFileSync(join(dir, "ledger.jsonl"), memoed.map((r) => JSON.stringify(r)).join("\n") + "\n");
    expect(verifyStore(m, new DeskStore(dir)).unmemoed).toEqual([recs[1].sliceId]);
    writeFileSync(join(dir, "ledger.jsonl"), lines.join("\n") + "\n");
  });

  it("catches a ledger action that isn't the decided one", () => {
    const lines = ledgerLines();
    const recs = lines.map((l) => JSON.parse(l));
    const other = recs[0].action === "SKIP" ? "WAIT" : "SKIP";
    const out = recs.map((r, k) => (k === 0 ? { ...r, action: other, reason: "relabelled after the fact" } : r));
    writeFileSync(join(dir, "ledger.jsonl"), out.map((r) => JSON.stringify(r)).join("\n") + "\n");
    expect(verifyStore(m, new DeskStore(dir)).problems.some((p) => p.includes(`ledger action ${other} ≠ decided ${recs[0].action}`))).toBe(true);
    writeFileSync(join(dir, "ledger.jsonl"), lines.join("\n") + "\n");
  });

  it("accepts a decided BUY booked as a SKIP when its transaction failed (the checked-in CODEC run), and nothing else", () => {
    const run = "examples/desk-devnet-codec";
    const cm = JSON.parse(readFileSync(join(run, "mandate.json"), "utf8"));
    expect(verifyStore(cm, new DeskStore(run)).problems).toEqual([]);
    const lines = readFileSync(join(run, "ledger.jsonl"), "utf8").trim().split("\n");
    const k = lines.findIndex((l) => JSON.parse(l).reason.startsWith("execution failed"));
    expect(k).toBeGreaterThanOrEqual(0);
    const copy = mkdtempSync(join(tmpdir(), "harbor-codec-"));
    const store = new DeskStore(run);
    const recs = store.records();
    // Same record, but the reason no longer says the transaction failed: now it's an unexplained relabel.
    const tampered = recs.map((r, n) => (n === k ? { ...r, reason: "R2 invented" } : r));
    const dst = new DeskStore(copy);
    tampered.forEach((r) => dst.append(r, store.raw(r.sliceId)!));
    expect(verifyStore(cm, dst).problems.some((p) => /ledger action SKIP ≠ decided BUY/.test(p))).toBe(true);
  });

  it("catches a decision recorded under another mandate", () => {
    const other = demoMandate({ dailyBudgetUsd: 40, hardCapUsd: 60 });
    expect(verifyStore(other, new DeskStore(dir)).problems.length).toBeGreaterThan(0);
  });
});
