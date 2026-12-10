import { describe, expect, it } from "vitest";
import { cpmmBuy, impactCap, liquidityL, modeledPremiumBps, reservesFromL } from "../src/core/impact.js";
import { demoMandate, mandateHash, validateMandate } from "../src/core/mandate.js";
import { closeDay, minSlice, premiumMultiplier, rollLedger, sizeSlice } from "../src/core/sizing.js";
import { adtv, intradayProfile, median, priceAt, twap, vwap, washStats, type Candle, type Trade } from "../src/core/stats.js";
import { merkleProof, merkleRoot, sha256Hex, verifyMerkleProof, canonicalJson } from "../src/core/hash.js";
import { feasibility } from "../src/core/feasibility.js";

describe("CPMM impact model", () => {
  it("matches the spec's worked numbers for PUMP/USDC (x = 3.664B, y = $8.886M)", () => {
    const x = 3.664e9;
    const y = 8.886e6;
    // $1k: 1.1 bps curve premium; $100k: 112 bps (fee excluded, q' = q(1-f)).
    expect(cpmmBuy(1000, x, y, 30).premiumExFee * 1e4).toBeCloseTo(1.12, 1);
    expect(cpmmBuy(100_000, x, y, 30).premiumExFee * 1e4).toBeCloseTo(112.2, 0);
  });

  it("a $10k one-shot into a $100k pool costs about 10.3% all-in", () => {
    const b = cpmmBuy(10_000, 1e6, 100_000, 30);
    expect(b.premiumAllIn).toBeGreaterThan(0.1);
    expect(b.premiumAllIn).toBeLessThan(0.106);
  });

  it("is consistent: tokensOut x avgPrice = q, the invariant grows only by the fee, post-mid = mid(1+q'/y)^2", () => {
    const x = 5e6, y = 250_000, q = 4321, fee = 30;
    const b = cpmmBuy(q, x, y, fee);
    expect(b.tokensOut * b.avgPrice).toBeCloseTo(q, 6);
    const qn = q * (1 - fee / 1e4);
    expect((x - b.tokensOut) * (y + qn)).toBeCloseTo(x * y, 0);
    expect(b.postMid).toBeCloseTo((y + qn) / (x - b.tokensOut), 9);
    expect(modeledPremiumBps(q, y, fee) / 1e4).toBeCloseTo(b.premiumAllIn, 9);
  });

  it("impactCap is the largest q whose curve premium equals I_max", () => {
    const y = 1_000_000;
    const q = impactCap(y, 50, 30);
    expect(cpmmBuy(q, 1e7, y, 30).premiumExFee * 1e4).toBeCloseTo(50, 6);
  });

  it("L = sqrt(xy) does not move with price, and reservesFromL inverts it", () => {
    const { x, y } = reservesFromL(1000, 0.25);
    expect(liquidityL(x, y)).toBeCloseTo(1000, 9);
    expect(y / x).toBeCloseTo(0.25, 12);
  });
});

describe("mandate", () => {
  it("demo mandate is valid and its hash is stable and key-order independent", () => {
    const m = demoMandate();
    expect(validateMandate(m)).toEqual([]);
    const rev = (v: unknown): unknown =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).reverse().map(([k, x]) => [k, rev(x)]))
        : v;
    const shuffled = rev(m) as typeof m;
    expect(JSON.stringify(shuffled)).not.toBe(JSON.stringify(m));
    expect(mandateHash(shuffled)).toBe(mandateHash(m));
    expect(mandateHash(demoMandate({ dailyBudgetUsd: 21, hardCapUsd: 31.5 }))).not.toBe(mandateHash(m));
  });
  it("rejects a hard cap that does not equal (1 + C) B_d and a participation above 10b-18's 25%", () => {
    expect(validateMandate(demoMandate({ hardCapUsd: 100 }))).toContain("hardCapUsd must equal (1 + carryCap) x dailyBudgetUsd");
    expect(validateMandate(demoMandate({ participationDay: 0.3 })).length).toBe(1);
  });
});

describe("slice sizing", () => {
  const m = demoMandate();
  const flat = new Array(96).fill(1 / 96);
  const deep = { profile: flat, adtv28: 2_000_000, volumeTrailSlot: 20_000, yEff: 8_886_000, premium: 0 };

  it("premium multiplier: 1 at VWAP, 1.5x well below, 0 at pi_max", () => {
    expect(premiumMultiplier(0, 0.04)).toBe(1);
    expect(premiumMultiplier(-0.02, 0.04)).toBe(1.5);
    expect(premiumMultiplier(-0.5, 0.04)).toBe(1.5);
    expect(premiumMultiplier(0.04, 0.04)).toBe(0);
    expect(premiumMultiplier(0.02, 0.04)).toBeCloseTo(0.5);
  });

  it("in a deep pool a $20/day budget is schedule-bound and sub-$1 slots wait as backlog", () => {
    const r = sizeSlice(m, 0, deep, { day: 0, carryIn: 0, spent: 0 }, 30);
    expect(r.binding).toBe("schedule");
    expect(r.raw).toBeCloseTo(20 / 96, 9);
    expect(r.belowMin).toBe(true);
    expect(r.size).toBe(0);
    // After 4 missed slots the backlog (4 x 0.208) spread over 92 slots + this slot's 0.208 is still < $1 ...
    const r4 = sizeSlice(m, 4, deep, { day: 0, carryIn: 0, spent: 0 }, 30);
    expect(r4.schedule.backlog).toBeCloseTo((4 * 20) / 96, 9);
    // ... but with yesterday's carry of $10 the slice clears the minimum.
    const rc = sizeSlice(m, 4, deep, { day: 0, carryIn: 10, spent: 0 }, 30);
    expect(rc.schedule.backlog).toBeCloseTo(10 + (4 * 20) / 96, 9);
  });

  it("in a thin pool participation binds and min(expected, realized) means fake volume can't raise the cap", () => {
    const thin = { profile: flat, adtv28: 9_600, volumeTrailSlot: 100, yEff: 50_000, premium: 0 };
    const big = demoMandate({ dailyBudgetUsd: 1000, hardCapUsd: 1500 });
    const r = sizeSlice(big, 10, thin, { day: 0, carryIn: 0, spent: 0 }, 1500);
    expect(r.binding).toBe("participation");
    expect(r.size).toBeCloseTo(0.05 * 100, 6);
    const washed = sizeSlice(big, 10, { ...thin, volumeTrailSlot: 1_000_000 }, { day: 0, carryIn: 0, spent: 0 }, 1500);
    expect(washed.terms.participation).toBeCloseTo(0.05 * 100, 6); // expected 9600/96 = 100 still binds
  });

  it("never exceeds the onchain remaining cap, the day budget or the catch-up cap", () => {
    const r = sizeSlice(m, 50, deep, { day: 0, carryIn: 10, spent: 29.9 }, 0.5);
    expect(r.size).toBe(0); // $0.10 left < $1 minimum
    expect(r.binding).toBe("budget_day");
    expect(r.raw).toBeCloseTo(0.1, 9);
    const rc = sizeSlice(demoMandate({ dailyBudgetUsd: 2000, hardCapUsd: 3000 }), 50, deep, { day: 0, carryIn: 0, spent: 0 }, 7.5);
    expect(rc.binding).toBe("onchain_cap");
    expect(rc.size).toBe(7.5);
    const big = demoMandate({ dailyBudgetUsd: 9600, hardCapUsd: 14400 });
    const rb = sizeSlice(big, 95, deep, { day: 0, carryIn: 4800, spent: 0 }, 14400);
    expect(rb.binding).toBe("catchup");
    expect(rb.size).toBeCloseTo((4 * 9600) / 96, 6);
  });

  it("property: random inputs never break rho, rho_day, H, the impact cap or the day budget", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let i = 0; i < 5000; i++) {
      const Bd = 1 + rnd() * 50_000;
      const mm = demoMandate({ dailyBudgetUsd: Bd, hardCapUsd: 1.5 * Bd });
      const raw = Array.from({ length: 96 }, () => rnd());
      const tot = raw.reduce((a, b) => a + b, 0);
      const mk = { profile: raw.map((x) => x / tot), adtv28: rnd() * 5e6, volumeTrailSlot: rnd() * 1e5, yEff: rnd() * 1e7, premium: (rnd() - 0.5) * 0.2 };
      const k = Math.floor(rnd() * 96);
      const ledger = { day: 0, carryIn: rnd() * 0.5 * Bd, spent: rnd() * Bd };
      const cap = rnd() * 1.5 * Bd;
      const r = sizeSlice(mm, k, mk, ledger, cap);
      const s = r.size;
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(cap + 1e-9);
      expect(s).toBeLessThanOrEqual(0.05 * Math.min(mk.adtv28 * mk.profile[k], mk.volumeTrailSlot) + 1e-9);
      expect(ledger.spent + s).toBeLessThanOrEqual(Math.max(ledger.spent, 0.1 * mk.adtv28) + 1e-9);
      expect(s).toBeLessThanOrEqual(impactCap(mk.yEff, 50, 30) + 1e-9);
      expect(ledger.spent + s).toBeLessThanOrEqual(Math.max(ledger.spent, Bd + ledger.carryIn) + 1e-9);
      if (s > 0) expect(s).toBeGreaterThanOrEqual(minSlice(mm));
      if (mk.premium >= 0.04) expect(r.schedule.multiplier).toBe(0);
    }
  });

  it("carry-over is capped at C x B_d and the rest is forfeited, across skipped days too", () => {
    expect(closeDay(m, { day: 0, carryIn: 10, spent: 5 })).toEqual({ carryOut: 10, forfeited: 15 });
    expect(closeDay(m, { day: 0, carryIn: 0, spent: 25 })).toEqual({ carryOut: 0, forfeited: 0 });
    const l = rollLedger(m, { day: 0, carryIn: 0, spent: 0 }, 3);
    expect(l).toEqual({ day: 3, carryIn: 10, spent: 0 });
  });
});

describe("market statistics", () => {
  const day = 86400;
  const mk = (t: number, c: number, v: number): Candle => ({ t, o: c, h: c, l: c, c, v });

  it("median, VWAP, TWAP and priceAt use only closed candles", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    const cs = [mk(0, 1, 100), mk(60, 2, 300), mk(120, 10, 1000)];
    expect(vwap(cs, 60, 0, 120)).toBeCloseTo((1 * 100 + 2 * 300) / 400);
    expect(twap(cs, 60, 0, 180)).toBeCloseTo(13 / 3);
    expect(priceAt(cs, 60, 179)!.price).toBe(2); // the 120 candle closes at 180
    expect(priceAt(cs, 60, 180)!.price).toBe(10);
  });

  it("intraday profile is the per-slot median over full days, normalized", () => {
    const cs: Candle[] = [];
    for (let d = 0; d < 14; d++) for (let k = 0; k < 96; k++) cs.push(mk(d * day + k * 900, 1, k < 48 ? 3 : 1));
    const h = intradayProfile(cs, 900, 15, 14 * day + 10, 14);
    expect(h.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
    expect(h[0] / h[95]).toBeCloseTo(3);
  });

  it("ADTV is the median daily volume", () => {
    const cs: Candle[] = [];
    for (let d = 0; d < 28; d++) cs.push(mk(d * day, 1, d === 3 ? 1e9 : 100));
    expect(adtv(cs, day, 28 * day, 28)).toBe(100);
  });

  it("wash stats: round-trip share, top buyer, effective traders, allowlist", () => {
    const tr = (w: string, kind: "buy" | "sell", usd: number): Trade => ({ t: 10, wallet: w, kind, usd, price: 1, tx: "x" });
    const trades = [tr("A", "buy", 500), tr("A", "sell", 500), tr("B", "buy", 100), tr("C", "buy", 100), tr("MM", "buy", 10_000)];
    const s = washStats(trades, 0, 100, ["MM"]);
    expect(s.volumeUsd).toBe(1200);
    expect(s.roundTripShare).toBeCloseTo(1000 / 1200);
    expect(s.topBuyerShare).toBeCloseTo(500 / 700);
    expect(s.topBuyer).toBe("A");
    expect(s.nEff).toBeCloseTo(1 / ((1000 / 1200) ** 2 + 2 * (100 / 1200) ** 2));
    expect(s.excludedTrades).toBe(1);
  });
});

describe("hashing", () => {
  it("canonical JSON sorts keys at every depth", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [{ f: 1, e: 2 }] } })).toBe('{"a":{"c":[{"e":2,"f":1}],"d":2},"b":1}');
  });
  it("Merkle proofs verify for every leaf, odd counts included, and fail for a changed leaf", () => {
    for (const n of [1, 2, 3, 5, 8, 13]) {
      const leaves = Array.from({ length: n }, (_, i) => sha256Hex(`leaf${i}`));
      const root = merkleRoot(leaves);
      for (let i = 0; i < n; i++) expect(verifyMerkleProof(leaves[i], merkleProof(leaves, i), root)).toBe(true);
      expect(verifyMerkleProof(sha256Hex("evil"), merkleProof(leaves, 0), root)).toBe(n === 0);
    }
  });
});

describe("mid-day start", () => {
  it("a desk that starts at slot 48 gets half a day's budget and no backlog from before it started", () => {
    const m = demoMandate();
    const flat = new Array(96).fill(1 / 96);
    const mk = { profile: flat, adtv28: 2_000_000, volumeTrailSlot: 20_000, yEff: 8_886_000, premium: 0 };
    const l = rollLedger(m, null, 5, 48);
    expect(l.startSlot).toBe(48);
    const r = sizeSlice(m, 48, mk, l, 30);
    expect(r.schedule.backlog).toBe(0);
    expect(r.terms.budget_day).toBeCloseTo(10, 9);
    const r2 = sizeSlice(m, 52, mk, l, 30);
    expect(r2.schedule.backlog).toBeCloseTo((4 * 20) / 96, 9);
  });
});

describe("small budgets", () => {
  it("the $20/day demo buys $1 slices about every 5 slots and spends the day's budget", () => {
    const m = demoMandate();
    const flat = new Array(96).fill(1 / 96);
    const mk = { profile: flat, adtv28: 2_000_000, volumeTrailSlot: 20_000, yEff: 8_886_000, premium: 0 };
    let l = rollLedger(m, null, 5, 0);
    const buys: number[] = [];
    for (let k = 0; k < 96; k++) {
      const r = sizeSlice(m, k, mk, l, m.hardCapUsd - l.spent);
      if (!r.belowMin) {
        buys.push(k);
        l = { ...l, spent: l.spent + r.size };
      }
    }
    expect(buys.length).toBeGreaterThanOrEqual(18);
    expect(buys.length).toBeLessThanOrEqual(21);
    expect(buys[0]).toBeLessThanOrEqual(5);
    expect(l.spent).toBeGreaterThanOrEqual(19); // the last sub-$1 remainder carries into tomorrow
    expect(l.spent).toBeLessThanOrEqual(20 + 1e-9);
  });
});

describe("pre-trade feasibility", () => {
  it("passes the demo mandate on a deep pool and explains the slice", () => {
    const f = feasibility(demoMandate(), { adtv28: 2_000_000, yEff: 8_886_000 });
    expect(f.verdict).toBe("ok");
    expect(f.typicalSlice).toBe(1);
    expect(f.slicesPerDay).toBe(20);
  });
  it("refuses a budget above the day-participation cap and a pool too shallow for one minimum slice", () => {
    const big = feasibility(demoMandate({ dailyBudgetUsd: 50_000, hardCapUsd: 75_000 }), { adtv28: 200_000, yEff: 1_000_000 });
    expect(big.verdict).toBe("not-feasible");
    expect(big.messages[0]).toMatch(/above the 10% day-participation cap/);
    expect(big.maxDailyByParticipation).toBe(20_000);
    const shallow = feasibility(demoMandate(), { adtv28: 2_000_000, yEff: 100 }); // 50 bps of $100 depth is $0.50 < $1
    expect(shallow.verdict).toBe("not-feasible");
    expect(shallow.messages.join(" ")).toMatch(/too shallow/);
  });
});
