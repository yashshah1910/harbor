import { describe, expect, it } from "vitest";
import { demoMandate } from "../src/core/mandate.js";
import { pxPremium, r0Freshness, r1LpPull, r2Wash, r3Spike, r4QuoteGap, r5Safety, r6Slippage, type MarketView } from "../src/core/guards.js";
import { applyQuote, decide, EMPTY_STATE, nextState, sliceIdFor, type DecisionInput } from "../src/core/decide.js";
import { washStats, type Trade } from "../src/core/stats.js";

const T = 1_765_000_800; // a slot boundary
const m = demoMandate();
const g = m.guards;

function calmTrades(): Trade[] {
  const out: Trade[] = [];
  for (let i = 0; i < 60; i++) out.push({ t: T - 3600 + i * 60, wallet: `w${i % 30}`, kind: i % 3 ? "buy" : "sell", usd: 100 + (i % 7) * 10, price: 1, tx: `t${i}` });
  return out;
}

export function calmView(over: Partial<MarketView> = {}): MarketView {
  return {
    asOf: T,
    price: 1.0,
    newestCandleClose: T - 60,
    snapshotAt: T - 20,
    tradesPerHour: 300,
    liquidity: { method: "snapshots", netRemovalFrac: 0.001, maxSingleRemoveFrac: null, windowMinutes: 60 },
    wash: washStats(calmTrades(), T - 3600, T),
    washCoverageMinutes: 60,
    volume1h: 40_000,
    medianHourlyVolume7d: 35_000,
    traders1h: 170,
    tradersBaselinePerHour: 68,
    price1hAgo: 0.995,
    twap30m: 0.999,
    vwap7d: 1.01,
    safety: { mintAuthority: "no", freezeAuthority: "no", isHoneypot: "unknown" },
    ...over,
  };
}

describe("R0 data freshness", () => {
  it("passes fresh data, fails closed on missing or stale data", () => {
    expect(r0Freshness(calmView(), g).status).toBe("PASS");
    expect(r0Freshness(calmView({ price: null }), g).status).toBe("CANT_CHECK");
    expect(r0Freshness(calmView({ newestCandleClose: T - 400 }), g).status).toBe("CANT_CHECK");
    // A quiet pool (<= 50 trades/h) may have an older candle.
    expect(r0Freshness(calmView({ newestCandleClose: T - 400, tradesPerHour: 10 }), g).status).toBe("PASS");
  });
});

describe("R1 LP pull", () => {
  it("skips at 10% net removal with a 6h cooldown, pauses on a single 25% removal, fails closed without history", () => {
    const L = (n: number, s: number | null = null) => calmView({ liquidity: { method: "events", netRemovalFrac: n, maxSingleRemoveFrac: s, windowMinutes: 60, events: 3 } });
    expect(r1LpPull(L(0.05), g).status).toBe("PASS");
    const skip = r1LpPull(L(0.22), g);
    expect(skip.status).toBe("SKIP");
    expect(skip.reason).toContain("22.0%");
    expect(skip.until).toBe(T + 6 * 3600);
    expect(r1LpPull(L(0.3, 0.27), g).status).toBe("PAUSE");
    expect(r1LpPull(calmView({ liquidity: { method: "none", netRemovalFrac: null, maxSingleRemoveFrac: null, windowMinutes: null } }), g).status).toBe("CANT_CHECK");
    // Liquidity added (negative removal) passes.
    expect(r1LpPull(L(-0.5), g).status).toBe("PASS");
  });
});

describe("R2 wash / concentration", () => {
  it("passes a calm market", () => {
    expect(r2Wash(calmView(), g).status).toBe("PASS");
  });
  it("skips round-trip volume, a dominant buyer, too few traders, and volume without people", () => {
    const wash: Trade[] = [];
    for (let i = 0; i < 40; i++) wash.push({ t: T - 3000 + i * 60, wallet: "bot", kind: i % 2 ? "buy" : "sell", usd: 2000, price: 1, tx: `b${i}` });
    const v1 = calmView({ wash: washStats([...calmTrades(), ...wash], T - 3600, T) });
    const r = r2Wash(v1, g);
    expect(r.status).toBe("SKIP");
    expect(r.reason).toMatch(/round-trip/);

    const whale: Trade[] = [{ t: T - 100, wallet: "whale", kind: "buy", usd: 9000, price: 1, tx: "w" }];
    expect(r2Wash(calmView({ wash: washStats([...calmTrades(), ...whale], T - 3600, T) }), g).reason).toMatch(/one wallet/);

    const few: Trade[] = [1, 2, 3].map((i) => ({ t: T - i * 60, wallet: `x${i}`, kind: "buy" as const, usd: 1000, price: 1, tx: `f${i}` }));
    expect(r2Wash(calmView({ tradesPerHour: 3, wash: washStats(few, T - 3600, T) }), g).reason).toMatch(/effective traders/);

    const r4 = r2Wash(calmView({ volume1h: 200_000, medianHourlyVolume7d: 35_000, traders1h: 70, tradersBaselinePerHour: 68 }), g);
    expect(r4.status).toBe("SKIP");
    expect(r4.reason).toMatch(/volume 5\.7x normal/);
  });
  it("fails closed when the trades we hold don't cover what the pool reports, or a baseline is missing", () => {
    const few: Trade[] = [1, 2, 3].map((i) => ({ t: T - i * 60, wallet: `x${i}`, kind: "buy" as const, usd: 10, price: 1, tx: `f${i}` }));
    const thin = r2Wash(calmView({ tradesPerHour: 300, wash: washStats(few, T - 3600, T) }), g);
    expect(thin.status).toBe("CANT_CHECK");
    expect(thin.reason).toMatch(/only 3 trades/);
    expect(r2Wash(calmView({ medianHourlyVolume7d: null }), g).status).toBe("CANT_CHECK");
    expect(r2Wash(calmView({ traders1h: null }), g).status).toBe("CANT_CHECK");
  });
  it("can't check when the 300 trades on hand cover only a few minutes of a busy pool", () => {
    const r = r2Wash(calmView({ washCoverageMinutes: 4 }), g);
    expect(r.status).toBe("CANT_CHECK");
    expect(r.reason).toMatch(/cover only 4 min/);
  });
  it("a pool with no volume for 7 days that suddenly trades with few traders is refused", () => {
    expect(r2Wash(calmView({ volume1h: 50_000, medianHourlyVolume7d: 0, traders1h: 60, tradersBaselinePerHour: 68 }), g).reason).toMatch(/volume after 7 days without any/);
  });
  it("an allowlisted market maker's round-trips are ignored", () => {
    const mmTrades: Trade[] = [];
    for (let i = 0; i < 40; i++) mmTrades.push({ t: T - 3000 + i * 60, wallet: "MM", kind: i % 2 ? "buy" : "sell", usd: 2000, price: 1, tx: `m${i}` });
    expect(r2Wash(calmView({ wash: washStats([...calmTrades(), ...mmTrades], T - 3600, T, ["MM"]) }), g).status).toBe("PASS");
  });
});

describe("R3 spike and PX premium", () => {
  it("skips a +8% hour that sits 3% over VWAP, with a 2h cooldown", () => {
    const r = r3Spike(calmView({ price: 1.1, price1hAgo: 1.0, twap30m: 1.09, vwap7d: 1.0 }), g);
    expect(r.status).toBe("SKIP");
    expect(r.until).toBe(T + 7200);
  });
  it("a +8% hour that is still below VWAP (recovery from a dip) is not a spike", () => {
    expect(r3Spike(calmView({ price: 1.0, price1hAgo: 0.92, twap30m: 0.995, vwap7d: 1.05 }), g).status).toBe("PASS");
  });
  it("skips an unstable arrival (3% off the 30m TWAP)", () => {
    expect(r3Spike(calmView({ price: 1.0, twap30m: 0.96 }), g).reason).toMatch(/TWAP/);
  });
  it("PX blocks at pi_max over the 7d VWAP", () => {
    expect(pxPremium(calmView({ price: 1.04, vwap7d: 1.0 }), 0.04).status).toBe("SKIP");
    expect(pxPremium(calmView({ price: 1.039, vwap7d: 1.0 }), 0.04).status).toBe("PASS");
  });
});

describe("R4 quote gap, R5 safety, R6 slippage", () => {
  it("R4 passes a quote near the model, skips a bad route and a suspiciously good one", () => {
    const y = 1_000_000;
    // Model for $1000: P (1 + premium); a quote exactly at the model passes.
    const prem = (1 + (1000 * 0.997) / y) / 0.997;
    expect(r4QuoteGap(1000, 1000 / prem, 1, y, 30, g).status).toBe("PASS");
    expect(r4QuoteGap(1000, 1000 / (prem * 1.01), 1, y, 30, g).status).toBe("SKIP");
    expect(r4QuoteGap(1000, 1000 / (prem * 0.98), 1, y, 30, g).reason).toMatch(/better than the model/);
    expect(r4QuoteGap(1000, null, 1, y, 30, g).status).toBe("CANT_CHECK");
  });
  it("R5 pauses when the mint authority reappears or the token is a honeypot", () => {
    const base = { mintAuthority: "no", freezeAuthority: "no" };
    expect(r5Safety(calmView(), base, T).status).toBe("PASS");
    expect(r5Safety(calmView({ safety: { mintAuthority: "Abc", freezeAuthority: "no", isHoneypot: "no" } }), base, T).status).toBe("PAUSE");
    expect(r5Safety(calmView({ safety: { mintAuthority: "no", freezeAuthority: "no", isHoneypot: "yes" } }), base, T).status).toBe("PAUSE");
  });
  it("R5 can't check (rather than pausing) when the authorities are unknown", () => {
    const base = { mintAuthority: "no", freezeAuthority: "no" };
    expect(r5Safety(calmView({ safety: { mintAuthority: null, freezeAuthority: "no", isHoneypot: "no" } }), base, T).status).toBe("CANT_CHECK");
    expect(r5Safety(calmView({ safety: { mintAuthority: "no", freezeAuthority: null, isHoneypot: null } }), base, T).status).toBe("CANT_CHECK");
  });
  it("R6 asks for model impact + 25 bps, clamped to [10, 100], and skips beyond", () => {
    expect(r6Slippage(1, 8_886_000, 30, g).slippageBps).toBe(26);
    expect(r6Slippage(10_000, 100_000, 30, g).status).toBe("SKIP");
  });
});

describe("decide", () => {
  const flat = new Array(96).fill(1 / 96);
  const m200 = demoMandate({ dailyBudgetUsd: 200, hardCapUsd: 300 });
  const input = (over: Partial<DecisionInput> = {}): DecisionInput => ({
    mandate: m200,
    t: T,
    view: calmView(),
    market: { profile: flat, adtv28: 2_000_000, volumeTrailSlot: 10_000, yEff: 8_886_000 },
    ledger: { day: Math.floor(T / 86400), carryIn: 10, spent: 0 },
    onchain: { exists: true, remainingUsd: 300 },
    state: EMPTY_STATE,
    ...over,
  });

  it("buys when every rule passes and the slice clears the minimum", () => {
    const d = decide(input());
    expect(d.action).toBe("BUY");
    expect(d.sizing!.size).toBeGreaterThanOrEqual(1);
    expect(d.rules.map((r) => r.rule)).toEqual(["R0", "R1", "R2", "R3", "PX", "R5", "R6"]);
    expect(d.slippageBps).toBe(26);
  });
  it("the demo mandate ($20/day) can buy once its backlog clears the $1 minimum", () => {
    const demo = demoMandate();
    // Mid-morning with nothing spent: backlog of the schedule so far, price at its 7d VWAP.
    const d = decide(input({ mandate: demo, ledger: { day: Math.floor(T / 86400), carryIn: 0, spent: 0 }, onchain: { exists: true, remainingUsd: demo.hardCapUsd } }));
    expect(d.action).toBe("BUY");
    expect(d.sizing!.size).toBeGreaterThanOrEqual(1);
    expect(d.sizing!.terms.catchup).toBeGreaterThanOrEqual(1);
  });
  it("logs every rule even after the first refusal", () => {
    const d = decide(input({ view: calmView({ price: 1.2, price1hAgo: 1.0, twap30m: 1.19, vwap7d: 1.0 }) }));
    expect(d.action).toBe("SKIP");
    expect(d.reason).toMatch(/R3 spike/);
    expect(d.reason).toMatch(/PX price/);
    expect(d.rules.length).toBe(6);
    expect(d.newCooldowns.map((c) => c.rule)).toEqual(["R3"]);
  });
  it("fails closed: missing LP history blocks the buy", () => {
    const d = decide(input({ view: calmView({ liquidity: { method: "none", netRemovalFrac: null, maxSingleRemoveFrac: null, windowMinutes: null } }) }));
    expect(d.action).toBe("SKIP");
    expect(d.reason).toMatch(/R1 can't check/);
  });
  it("halts when the multisig removed the spending limit (kill switch)", () => {
    expect(decide(input({ onchain: { exists: false, remainingUsd: 0 } })).action).toBe("HALT");
  });
  it("respects cooldowns and pauses carried in state", () => {
    const d1 = decide(input({ view: calmView({ liquidity: { method: "events", netRemovalFrac: 0.2, maxSingleRemoveFrac: 0.1, windowMinutes: 60 } }) }));
    const s1 = nextState(EMPTY_STATE, d1);
    expect(s1.cooldowns[0].until).toBe(T + 6 * 3600);
    const d2 = decide(input({ t: T + 900, state: s1 }));
    expect(d2.action).toBe("SKIP");
    expect(d2.reason).toMatch(/R1 cooldown/);
    const d3 = decide(input({ t: T + 6 * 3600, state: s1 }));
    expect(d3.action).toBe("BUY");
    const p = nextState(EMPTY_STATE, decide(input({ view: calmView({ safety: { mintAuthority: "X", freezeAuthority: "no", isHoneypot: "no" } }) })));
    expect(decide(input({ t: T + 900, state: p })).action).toBe("PAUSE");
  });
  it("waits (backlog) when what is owed so far is under the minimum", () => {
    // The desk starts at this slot, so nothing is owed yet but this slot's $0.21.
    const k = Math.floor((T % 86400) / 900);
    const d = decide(input({ mandate: m, ledger: { day: Math.floor(T / 86400), carryIn: 0, spent: 0, startSlot: k }, onchain: { exists: true, remainingUsd: 30 } }));
    expect(d.action).toBe("WAIT");
    expect(d.reason).toMatch(/below the \$1\.00 minimum/);
  });
  it("R4 via applyQuote can turn a BUY into a SKIP; slice ids are per mandate, date and slot", () => {
    const d = decide(input());
    expect(applyQuote(d, m200, 8_886_000, 1.0, d.sizing!.size / 1.003).action).toBe("BUY");
    expect(applyQuote(d, m200, 8_886_000, 1.0, d.sizing!.size / 1.02).action).toBe("SKIP");
    expect(applyQuote(d, m200, 8_886_000, 1.0, null).reason).toMatch(/R4 can't check/);
    expect(sliceIdFor("abcdef0123", T, 15)).toMatch(/^abcdef01-\d{8}-\d{3}$/);
  });
});
