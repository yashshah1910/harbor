import { describe, expect, it } from "vitest";
import { receipt } from "../src/desk/tick.js";

const base = {
  asOf: 10_000,
  pool: {} as any,
  m1: [
    { t: 10_000 - 900, o: 1, h: 1, l: 1, c: 1, v: 100 },
    { t: 10_000 - 120, o: 1, h: 1, l: 1, c: 1, v: 300 },
    { t: 10_000 - 60, o: 1, h: 1, l: 1, c: 1, v: 100 },
    { t: 10_000, o: 1, h: 1, l: 1, c: 1, v: 999 }, // not closed at asOf: excluded
  ],
  m15: [],
  h1: [],
  trades: [
    { t: 10_000 - 400, wallet: "a", kind: "buy" as const, usd: 1000, price: 5, tx: "x" }, // older than 5 min: excluded
    { t: 10_000 - 100, wallet: "b", kind: "buy" as const, usd: 100, price: 1.0, tx: "y" },
    { t: 10_000 - 50, wallet: "c", kind: "sell" as const, usd: 300, price: 1.2, tx: "z" },
  ],
  token: null,
  liqEvents: null,
  prevL: [],
  provs: [],
};

describe("receipt", () => {
  it("weights recent trades by USD and counts only closed candles in the last slot", () => {
    const r = receipt(base as any, 1.2, 50, 15);
    expect(r.recentVwap).toBeCloseTo((100 * 1.0 + 300 * 1.2) / 400, 10);
    expect(r.vsRecentVwapBps).toBeCloseTo((1.2 / 1.15 - 1) * 1e4, 6);
    expect(r.slotParticipation).toBeCloseTo(50 / 500, 10);
  });
  it("returns nulls when there is nothing to compare against", () => {
    const r = receipt({ ...base, trades: [], m1: [] } as any, 1, 10, 15);
    expect(r).toEqual({ recentVwap: null, vsRecentVwapBps: null, slotParticipation: null });
  });
});
