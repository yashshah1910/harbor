// Integration test: the mainnet Squads v4 program bytes (read from a public RPC once, cached in data/cache,
// checked against a pinned sha256) enforce Harbor's spending limit inside LiteSVM.
// The tests are reported as skipped (not passed) if the bytes are not cached and the network is down.
import { describe, expect, it, beforeAll } from "vitest";
import { Keypair } from "@solana/web3.js";
import type { Chain } from "../src/chain/chain.js";
import { localSquadsChain, errorName, executeSlice, killSwitch, readSpendingLimit, rogueProbe, setupTreasury, wrongDestinationProbe, type Treasury } from "../src/chain/squads.js";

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
    const keys = { members: [Keypair.generate(), Keypair.generate()] as [Keypair, Keypair], createKey: Keypair.generate(), executor: Keypair.generate(), venue: Keypair.generate(), usdcMint: Keypair.generate(), tokenMint: Keypair.generate(), limitCreateKey: Keypair.generate() };
    t = (await setupTreasury(chain, payer, keys, { hardCapUsd: 30, vaultFundingUsd: 1000, venueInventoryTokens: 1e6, tokenDecimals: 6, mandateHash: "test" })).treasury;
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
  it("is configured with the cap, the executor as only member and the venue as only destination", async (ctx) => {
    if (!ready) ctx.skip();
    const l = await readSpendingLimit(chain, t);
    expect(l).toMatchObject({ exists: true, amount: 30, remaining: 30 });
    expect(l.members).toEqual([t.keys.executor.publicKey.toBase58()]);
    expect(l.destinations).toEqual([t.keys.venue.publicKey.toBase58()]);
  });
  it("runs an atomic spend → swap → burn → memo slice and decrements the cap", async (ctx) => {
    if (!ready) ctx.skip();
    const ex = await executeSlice(chain, t, 7.5, 3000, "harbor:test");
    expect(ex.result.ok).toBe(true);
    expect(ex.usdcSpent).toBeCloseTo(7.5, 6);
    expect(ex.tokensBurned).toBeCloseTo(3000, 6);
    expect((await readSpendingLimit(chain, t)).remaining).toBeCloseTo(22.5, 6);
  });
  it("rejects spending past the cap and to a foreign destination", async (ctx) => {
    if (!ready) ctx.skip();
    expect(errorName(await rogueProbe(chain, t, 22.51))).toBe("SpendingLimitExceeded");
    expect(errorName(await wrongDestinationProbe(chain, t, Keypair.generate().publicKey))).toBe("InvalidDestination");
    // A stolen executor key cannot pay itself either.
    expect(errorName(await wrongDestinationProbe(chain, t, t.keys.executor.publicKey))).toBe("InvalidDestination");
    // A failed slice moves nothing (atomic): a slice over the cap leaves the cap untouched.
    const bad = await executeSlice(chain, t, 25, 100, "harbor:test-over");
    expect(bad.result.ok).toBe(false);
    expect((await readSpendingLimit(chain, t)).remaining).toBeCloseTo(22.5, 6);
  });
  it("the cap resets after a full day", async (ctx) => {
    if (!ready || !chain.warp) ctx.skip();
    await chain.warp!(86401);
    expect((await readSpendingLimit(chain, t)).remaining).toBe(30);
    expect((await executeSlice(chain, t, 29, 100, "harbor:test-next-day")).result.ok).toBe(true);
  });
  it("the kill switch closes the limit and every later spend fails", async (ctx) => {
    if (!ready) ctx.skip();
    await killSwitch(chain, t);
    expect((await readSpendingLimit(chain, t)).exists).toBe(false);
    expect((await rogueProbe(chain, t, 1)).ok).toBe(false);
  });
});
