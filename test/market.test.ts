import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeskStore } from "../src/desk/store.js";
import { checkMarket, type MarketDeps } from "../src/desk/market-check.js";

const T = 1_796_935_380;
const candles = Array.from({ length: 30 }, (_, i) => ({ t: T - 1800 + i * 60, o: 1 + i / 100, h: 1.1 + i / 100, l: 0.9 + i / 100, c: 1 + i / 100, v: 100 + i }));
const trades = [
  { t: T - 600, wallet: "W1", kind: "buy", usd: 10, price: 1, tx: "sigA" },
  { t: T - 300, wallet: "W2", kind: "sell", usd: 12, price: 1, tx: "sigB" },
];

function store(edit?: (raw: any) => void) {
  const dir = mkdtempSync(join(tmpdir(), "harbor-market-"));
  const s = new DeskStore(dir);
  const raw: any = { asOf: T, pool: { address: "POOL" }, m1: structuredClone(candles), trades: structuredClone(trades) };
  edit?.(raw);
  writeFileSync(join(dir, "evidence", "x-20261210-082.json"), JSON.stringify(raw));
  writeFileSync(join(dir, "ledger.jsonl"), JSON.stringify({ sliceId: "x-20261210-082", t: T }) + "\n");
  return s;
}

const chain: Record<string, { blockTime: number; accounts: string[] }> = {
  sigA: { blockTime: T - 600, accounts: ["W1", "POOL"] },
  sigB: { blockTime: T - 299, accounts: ["W2", "POOL"] },
};
const deps = (over: Partial<MarketDeps> = {}): MarketDeps => ({
  fetchM1: async () => candles,
  sigsExist: async (sigs) => sigs.map((s) => s in chain),
  txInfo: async (sig) => chain[sig] ?? null,
  timeSample: 2,
  ...over,
});

describe("verify --market", () => {
  it("accepts evidence that matches CoinGecko and the chain", async () => {
    const r = await checkMarket(store(), deps());
    expect(r.problems).toEqual([]);
    expect([r.decisions, r.trades, r.tradesFound, r.tradesTimed]).toEqual([1, 2, 2, 2]);
    expect(r.candlesCompared).toBe(29); // the last candle was still forming at decision time
  });

  it("catches an edited candle, even with every hash recomputed", async () => {
    const r = await checkMarket(store((raw) => (raw.m1[10].c *= 1.02)), deps());
    expect(r.problems.some((p) => /1 stored 1-minute candle\(s\) differ from CoinGecko .* c stored/.test(p))).toBe(true);
  });

  it("catches an invented trade and a trade moved to another wallet", async () => {
    let r = await checkMarket(store((raw) => raw.trades.push({ ...trades[0], tx: "sigFAKE" })), deps({ timeSample: 0 }));
    expect(r.problems.some((p) => /1 stored trade\(s\) have no transaction on Solana mainnet/.test(p))).toBe(true);
    r = await checkMarket(store((raw) => (raw.trades[0].wallet = "W9")), deps());
    expect(r.problems.some((p) => /wallet W9.* is not in the transaction/.test(p))).toBe(true);
  });
});
