// Integration test: the mainnet Squads v4 program bytes (read from a public RPC once, cached in data/cache,
// checked against a pinned sha256) enforce Harbor's spending limit inside LiteSVM.
// The tests are reported as skipped (not passed) if the bytes are not cached and the network is down.
import { describe, expect, it, beforeAll } from "vitest";
import { Keypair } from "@solana/web3.js";
import type { Chain } from "../src/chain/chain.js";
import { localSquadsChain, errorName, executeSlice, killSwitch, readSpendingLimit, rogueProbe, setupTreasury, tokenBalance, venueDrainProbe, venueQuote, wrongDestinationProbe, type Treasury } from "../src/chain/squads.js";
import { decodePool, poolAta } from "../src/chain/venue.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";

let chain: Chain;
let t: Treasury;
let ready = false;
let pinned = false;

beforeAll(async () => {
  try {
    const local = await localSquadsChain();
    chain = local.chain;
    pinned = local.program.pinned;
    const payer = Keypair.generate();
    await chain.fund(payer.publicKey, 10e9);
    const keys = { members: [Keypair.generate(), Keypair.generate()] as [Keypair, Keypair], createKey: Keypair.generate(), executor: Keypair.generate(), usdcMint: Keypair.generate(), tokenMint: Keypair.generate(), limitCreateKey: Keypair.generate() };
    t = (await setupTreasury(chain, payer, keys, { hardCapUsd: 30, vaultFundingUsd: 1000, venueInventoryTokens: 1e6, venueReserves: { usdc: 10_000, tokens: 4_000_000 }, feeBps: 30, tokenDecimals: 6, mandateHash: "test" })).treasury;
    ready = true;
  } catch (e) {
    console.warn(`skipping onchain tests: ${(e as Error).message}`);
  }
}, 60_000);

describe("Squads v4 spending limit (real program bytecode in LiteSVM)", () => {
  it("runs the pinned mainnet build", (ctx) => {
    if (!ready) ctx.skip();
    expect(pinned).toBe(true);
  });
  it("is configured with the cap, the executor as only member and the venue pool as only destination", async (ctx) => {
    if (!ready) ctx.skip();
    const l = await readSpendingLimit(chain, t);
    expect(l).toMatchObject({ exists: true, amount: 30, remaining: 30 });
    expect(l.members).toEqual([t.keys.executor.publicKey.toBase58()]);
    expect(l.destinations).toEqual([t.venuePool.toBase58()]);
  });
  it("runs an atomic spend → venue swap-and-burn → memo slice and decrements the cap", async (ctx) => {
    if (!ready) ctx.skip();
    const q = await venueQuote(chain, t, 7.5);
    // 7.5 USDC less the 30 bps fee into 10,000 USDC / 4,000,000 tokens: about 2,982 tokens.
    expect(q).toBeCloseTo((4_000_000 * 7.5 * 0.997) / (10_000 + 7.5 * 0.997), 3);
    const supply0 = (await chain.accountData(t.tokenMint))!.readBigUInt64LE(36);
    const ex = await executeSlice(chain, t, 7.5, q * 0.995, "harbor:test");
    expect(ex.result.ok).toBe(true);
    expect(ex.usdcSpent).toBeCloseTo(7.5, 6);
    expect(ex.tokensBurned).toBeCloseTo(q, 5);
    // Burned means gone from the supply, not moved somewhere.
    expect(Number(supply0 - (await chain.accountData(t.tokenMint))!.readBigUInt64LE(36)) / 1e6).toBeCloseTo(q, 5);
    // The executor never held USDC or tokens; the pool keeps the USDC and can't send it anywhere.
    expect(await tokenBalance(chain, getAssociatedTokenAddressSync(t.tokenMint, t.keys.executor.publicKey))).toBe(0n);
    expect(await tokenBalance(chain, poolAta(t.usdcMint, t.venuePool))).toBe(7_500_000n);
    const pool = decodePool((await chain.accountData(t.venuePool))!);
    expect([pool.reserveUsdc, pool.usdcSeen, pool.totalUsdcIn]).toEqual([10_007_500_000n, 7_500_000n, 7_500_000n]);
    expect((await readSpendingLimit(chain, t)).remaining).toBeCloseTo(22.5, 6);
  });
  it("a slippage floor the pool can't meet fails the whole slice, and nothing moves", async (ctx) => {
    if (!ready) ctx.skip();
    const q = await venueQuote(chain, t, 1);
    const bad = await executeSlice(chain, t, 1, q * 1.01, "harbor:test-slippage");
    expect(errorName(bad.result)).toBe("Slippage");
    expect((await readSpendingLimit(chain, t)).remaining).toBeCloseTo(22.5, 6);
  });
  it("a stolen executor key can't take the USDC the pool received", async (ctx) => {
    if (!ready) ctx.skip();
    const r = await venueDrainProbe(chain, t);
    expect(r.ok).toBe(false);
    expect(errorName(r)).toMatch(/owner does not match/i);
    expect(await tokenBalance(chain, poolAta(t.usdcMint, t.venuePool))).toBe(7_500_000n);
  });
  it("rejects spending past the cap and to a foreign destination", async (ctx) => {
    if (!ready) ctx.skip();
    expect(errorName(await rogueProbe(chain, t, 22.51))).toBe("SpendingLimitExceeded");
    expect(errorName(await wrongDestinationProbe(chain, t, Keypair.generate().publicKey))).toBe("InvalidDestination");
    // A stolen executor key cannot pay itself either.
    expect(errorName(await wrongDestinationProbe(chain, t, t.keys.executor.publicKey))).toBe("InvalidDestination");
    // A failed slice moves nothing (atomic): a slice over the cap leaves the cap untouched.
    const bad = await executeSlice(chain, t, 25, 0, "harbor:test-over");
    expect(bad.result.ok).toBe(false);
    expect((await readSpendingLimit(chain, t)).remaining).toBeCloseTo(22.5, 6);
  });
  it("the cap resets after a full day", async (ctx) => {
    if (!ready || !chain.warp) ctx.skip();
    await chain.warp!(86401);
    expect((await readSpendingLimit(chain, t)).remaining).toBe(30);
    expect((await executeSlice(chain, t, 29, 0, "harbor:test-next-day")).result.ok).toBe(true);
  });
  it("the kill switch closes the limit and every later spend fails", async (ctx) => {
    if (!ready) ctx.skip();
    await killSwitch(chain, t);
    expect((await readSpendingLimit(chain, t)).exists).toBe(false);
    expect((await rogueProbe(chain, t, 1)).ok).toBe(false);
  });
});
