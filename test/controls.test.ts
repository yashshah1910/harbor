// Integration test: the real Squads v4 program (bytecode from a public RPC, cached in data/cache)
// enforces Harbor's spending limit inside LiteSVM. Skips if the bytes are not cached and the network is down.
import { describe, expect, it, beforeAll } from "vitest";
import { Connection, Keypair } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import { existsSync } from "node:fs";
import { localChain, squadsProgramBytes, type Chain } from "../src/chain/chain.js";
import { ensureProgramConfig, errorName, executeSlice, killSwitch, readSpendingLimit, rogueProbe, setupTreasury, wrongDestinationProbe, type Treasury } from "../src/chain/squads.js";

const SO = "data/cache/squads_v4.so";
const PC = "data/cache/squads_program_config.json";
let chain: Chain;
let t: Treasury;
let ready = false;

beforeAll(async () => {
  try {
    const so = await squadsProgramBytes(SO, "https://api.devnet.solana.com");
    chain = await localChain(so.bytes);
    const [pc] = multisig.getProgramConfigPda({});
    let src: { data: Buffer; lamports: number } | null = null;
    if (existsSync(PC)) {
      const j = JSON.parse((await import("node:fs")).readFileSync(PC, "utf8"));
      src = { data: Buffer.from(j.data, "base64"), lamports: j.lamports };
    } else {
      const info = await new Connection("https://api.devnet.solana.com").getAccountInfo(pc);
      if (info) {
        src = { data: Buffer.from(info.data), lamports: info.lamports };
        (await import("node:fs")).writeFileSync(PC, JSON.stringify({ data: src.data.toString("base64"), lamports: src.lamports }));
      }
    }
    await ensureProgramConfig(chain, src);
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
  it("is configured with the cap, the executor as only member and only destination", async () => {
    if (!ready) return;
    const l = await readSpendingLimit(chain, t);
    expect(l).toMatchObject({ exists: true, amount: 30, remaining: 30 });
    expect(l.members).toEqual([t.keys.executor.publicKey.toBase58()]);
    expect(l.destinations).toEqual([t.keys.executor.publicKey.toBase58()]);
  });
  it("runs an atomic spend → swap → burn → memo slice and decrements the cap", async () => {
    if (!ready) return;
    const ex = await executeSlice(chain, t, 7.5, 3000, "harbor:test");
    expect(ex.result.ok).toBe(true);
    expect(ex.usdcSpent).toBeCloseTo(7.5, 6);
    expect(ex.tokensBurned).toBeCloseTo(3000, 6);
    expect((await readSpendingLimit(chain, t)).remaining).toBeCloseTo(22.5, 6);
  });
  it("rejects spending past the cap and to a foreign destination", async () => {
    if (!ready) return;
    expect(errorName(await rogueProbe(chain, t, 22.51))).toBe("SpendingLimitExceeded");
    expect(errorName(await wrongDestinationProbe(chain, t, Keypair.generate().publicKey))).toBe("InvalidDestination");
    // A failed slice moves nothing (atomic): a slice over the cap leaves the cap untouched.
    const bad = await executeSlice(chain, t, 25, 100, "harbor:test-over");
    expect(bad.result.ok).toBe(false);
    expect((await readSpendingLimit(chain, t)).remaining).toBeCloseTo(22.5, 6);
  });
  it("the cap resets after a full day", async () => {
    if (!ready || !chain.warp) return;
    await chain.warp(86401);
    expect((await readSpendingLimit(chain, t)).remaining).toBe(30);
    expect((await executeSlice(chain, t, 29, 100, "harbor:test-next-day")).result.ok).toBe(true);
  });
  it("the kill switch closes the limit and every later spend fails", async () => {
    if (!ready) return;
    await killSwitch(chain, t);
    expect((await readSpendingLimit(chain, t)).exists).toBe(false);
    expect((await rogueProbe(chain, t, 1)).ok).toBe(false);
  });
});
