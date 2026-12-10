import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { selectUniverse, eligible, type Candidate, type Plan } from "../src/backtest/universe.js";

const plan: Plan = JSON.parse(readFileSync(new URL("../prereg/plan.json", import.meta.url), "utf8"));
const SOL = "So11111111111111111111111111111111111111112";
const mk = (i: number, reserve: number, over: Partial<Candidate> = {}): Candidate => ({
  address: `pool${i}`, name: `T${i} / SOL`, dex: "pumpswap", baseMint: `mint${i}`, quoteMint: SOL,
  createdAt: "2026-07-01T00:00:00Z", reserveUsd: reserve, volume24h: 1, source: "x", ...over,
});

describe("pre-registered universe selection", () => {
  it("applies eligibility: age, quote, base, dex", () => {
    expect(eligible(mk(1, 1e5), plan)).toBe(true);
    expect(eligible(mk(1, 1e5, { createdAt: "2026-09-10T00:00:00Z" }), plan)).toBe(false);
    expect(eligible(mk(1, 1e5, { quoteMint: "other" }), plan)).toBe(false);
    expect(eligible(mk(1, 1e5, { baseMint: SOL }), plan)).toBe(false);
    expect(eligible(mk(1, 1e5, { dex: "raydium-clmm" }), plan)).toBe(false);
  });
  it("fills bands to their counts in hash order, is order-independent and never picks a pool twice", () => {
    const cands = Array.from({ length: 200 }, (_, i) => mk(i, [10e3, 100e3, 500e3, 2e6, 8e6][i % 5]));
    const a = selectUniverse(cands, plan);
    const b = selectUniverse([...cands].reverse(), plan);
    expect(a.map((x) => x.address)).toEqual(b.map((x) => x.address));
    expect(new Set(a.map((x) => x.address)).size).toBe(a.length);
    const byBand = (n: string) => a.filter((x) => x.band === n).length;
    expect(byBand("$50k-250k")).toBe(5);
    expect(byBand("$5M+")).toBe(3);
    expect(a.filter((x) => x.dead).length).toBe(5);
    for (const x of a.filter((x) => x.band === "$1M-5M")) expect(x.reserveUsd).toBe(2e6);
  });
  it("always includes the forced PUMP/USDC pool when it is a candidate", () => {
    const pump = mk(999, 1.7e7, { address: "2uF4Xh61rDwxnG9woyxsVQP7zuA6kLFpb3NvnRQeoiSd", quoteMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" });
    const cands = [...Array.from({ length: 50 }, (_, i) => mk(i, 8e6)), pump];
    expect(selectUniverse(cands, plan).filter((x) => x.band === "$5M+").map((x) => x.address)).toContain(pump.address);
  });
});
