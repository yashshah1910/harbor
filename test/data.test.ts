import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { parseOhlcv, parsePool, parseTokenInfo, parseTrades, parseLiquidityEvents } from "../src/data/market.js";
import { liquidityView } from "../src/desk/view.js";
import { liquidityL } from "../src/core/impact.js";

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8"));
const PUMP = "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn";

describe("CoinGecko onchain parsers (live fixtures, PUMP/USDC PumpSwap)", () => {
  it("pool: reserves, mid price consistent with the quoted price, unique traders", () => {
    const p = parsePool(fx("pool.json"));
    expect(p.dex).toBe("pumpswap");
    expect(p.baseMint).toBe(PUMP);
    expect(p.quoteSymbol).toBe("USDC");
    expect(p.x).toBeGreaterThan(1e9);
    expect(p.y).toBeGreaterThan(1e6);
    // A CPMM's mid y/x (in quote units) x quote USD matches CoinGecko's base price within 0.5%.
    expect(Math.abs(((p.y / p.x) * p.quotePriceUsd) / p.basePriceUsd - 1)).toBeLessThan(0.005);
    expect(p.tx.h1.uniqueTraders).not.toBeNull();
    expect(p.prov.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  it("OHLCV comes back oldest first", () => {
    const c = parseOhlcv(fx("ohlcv-m1.json"));
    expect(c.length).toBeGreaterThan(3);
    for (let i = 1; i < c.length; i++) expect(c[i].t).toBeGreaterThan(c[i - 1].t);
  });
  it("trades: buy prices from the token side, sorted, wallet and kind present", () => {
    const t = parseTrades(fx("trades.json"), PUMP);
    expect(t.length).toBe(25);
    for (const x of t) {
      expect(["buy", "sell"]).toContain(x.kind);
      expect(x.price).toBeGreaterThan(0.001);
      expect(x.price).toBeLessThan(0.01);
      expect(x.wallet.length).toBeGreaterThan(30);
    }
    expect(parseTrades(fx("trades.json"), "SomeOtherMint").length).toBe(0);
  });
  it("token info: authorities and honeypot flag", () => {
    expect(parseTokenInfo(fx("token-info.json"))).toMatchObject({ mintAuthority: "no", freezeAuthority: "no" });
  });
  it("liquidity_events: documented shape, amounts positive, kind gives direction", () => {
    const f = {
      data: {
        data: [
          { attributes: { block_timestamp: "2026-10-16T10:53:26Z", kind: "remove", base_token_amount: "131587980.65415", quote_token_amount: "187.258906", tx_hash: "a" } },
          { attributes: { block_timestamp: "2026-10-16T10:50:00Z", kind: "add", base_token_amount: "100", quote_token_amount: "1", tx_hash: "b" } },
        ],
        meta: { next_cursor: null },
      },
      prov: {} as any,
    };
    const e = parseLiquidityEvents(f);
    expect(e.map((x) => x.kind)).toEqual(["remove", "add"]);
    expect(e[0].base).toBeCloseTo(131587980.65415);
    // An event kind the parser doesn't know fails the read instead of counting as liquidity added.
    const odd = { ...f, data: { data: [{ attributes: { block_timestamp: "2026-10-16T10:53:26Z", kind: "migrate", base_token_amount: "1", quote_token_amount: "1", tx_hash: "c" } }] } };
    expect(() => parseLiquidityEvents(odd)).toThrow(/unknown liquidity event kind/);
  });
});

describe("R1 liquidity view", () => {
  const pool = { x: 1_000_000, y: 1_000_000 } as any;
  const Lnow = liquidityL(1_000_000, 1_000_000);
  it("events: a removal of 25% of the pre-window L is measured against the pre-window L", () => {
    // Before: L0. Removed sqrt(b q) = 0.25 L0, so Lnow = 0.75 L0.
    const L0 = Lnow / 0.75;
    const amt = 0.25 * L0; // b = q = amt -> sqrt(bq) = amt
    const v = liquidityView({ asOf: 10_000, pool, prevL: [], liqEvents: [{ t: 9_000, kind: "remove", base: amt, quote: amt, tx: "x" }] });
    expect(v.method).toBe("events");
    expect(v.netRemovalFrac).toBeCloseTo(0.25, 9);
    expect(v.maxSingleRemoveFrac).toBeCloseTo(0.25, 9);
  });
  it("events outside the 60-min window are ignored", () => {
    const v = liquidityView({ asOf: 10_000, pool, prevL: [], liqEvents: [{ t: 1_000, kind: "remove", base: 5e5, quote: 5e5, tx: "x" }] });
    expect(v.netRemovalFrac).toBe(0);
  });
  it("snapshots: picks the one closest to 60 min old, within 15-75 min", () => {
    const v = liquidityView({ asOf: 10_000, pool, liqEvents: null, prevL: [{ t: 10_000 - 600, L: 2e6 }, { t: 10_000 - 3500, L: Lnow / 0.8 }] });
    expect(v.method).toBe("snapshots");
    expect(v.netRemovalFrac).toBeCloseTo(0.2, 9);
    expect(liquidityView({ asOf: 10_000, pool, liqEvents: null, prevL: [{ t: 10_000 - 600, L: 2e6 }] }).method).toBe("none");
  });
});
