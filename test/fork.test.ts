// The mainnet slice on a fork: real Meteora DAMM v2 bytes (pinned sha256, fetched once) and a real MET/USDC
// pool's accounts (committed snapshot), the Squads v4 mainnet build, and Harbor's burner, in LiteSVM.
import { beforeAll, describe, expect, it } from "vitest";
import { Keypair } from "@solana/web3.js";
import { DAMM_V2_MAINNET_SHA256, forkQuote, forkSlice, loadFork, mintSupply, setupForkTreasury, type Fork } from "../src/chain/fork.js";
import { burnerAtas, burnerInitIx, dammSpotUsdc } from "../src/chain/burner.js";
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { errorName, rogueProbe, tokenBalance, wrongDestinationProbe, type Treasury } from "../src/chain/squads.js";
import { marketFloorTokens } from "../src/desk/tick.js";
import { r6Slippage } from "../src/core/guards.js";
import { DEFAULT_GUARDS } from "../src/core/mandate.js";

let f: Fork;
let t: Treasury;
let executor: Keypair;
const H = 30;

beforeAll(async () => {
  f = await loadFork("programs/harbor-burner/fork/met-usdc.json");
  const kp = () => Keypair.generate();
  executor = kp();
  const keys = { members: [kp(), kp()] as [Keypair, Keypair], createKey: kp(), executor, usdcMint: kp(), tokenMint: kp(), limitCreateKey: kp() };
  t = (await setupForkTreasury(f, kp(), keys, H, 1000, "test")).treasury;
}, 120_000);

describe("mainnet fork: the burner buys through a real DAMM v2 pool and burns", () => {
  it("runs the pinned mainnet DAMM v2 build", () => {
    expect(f.damm.sha256).toBe(DAMM_V2_MAINNET_SHA256);
  });

  it("one slice: the cap pays the burner, the real pool fills it, the supply drops by exactly what was bought", async () => {
    const quote = await forkQuote(f, t, 5);
    const supply0 = await mintSupply(f.chain, f.cfg.tokenMint);
    const s = await forkSlice(f, t, 5, (quote * 995n) / 1000n, "harbor:v1|test|slice");
    expect(s.result.ok).toBe(true);
    expect(s.usdcSpent).toBeCloseTo(5, 9);
    expect(s.poolUsdcIn).toBeCloseTo(5, 9); // all of it reached the pool; the 1% fee is taken in the pool
    expect(s.bought).toBeCloseTo(Number(quote) / 10 ** f.tokenDecimals, 9);
    expect(Number(supply0 - (await mintSupply(f.chain, f.cfg.tokenMint))) / 10 ** f.tokenDecimals).toBeCloseTo(s.bought, 9);
    // Price: the pool's spot plus its 1% base fee plus a sliver of impact, which is what Harbor's model says.
    const spot = dammSpotUsdc(f.pool, f.cfg.usdcMint, 6, f.tokenDecimals);
    expect((s.fillPrice / spot - 1) * 1e4).toBeGreaterThan(100);
    expect((s.fillPrice / spot - 1) * 1e4).toBeLessThan(102);
    // Nothing is left behind: the burner holds no USDC and no tokens, and the executor holds nothing.
    const { usdc, token } = burnerAtas(f.cfg);
    expect(await tokenBalance(f.chain, usdc)).toBe(0n);
    expect(await tokenBalance(f.chain, token)).toBe(0n);
  });

  it("a floor above what the pool gives fails the whole slice, and nothing moves", async () => {
    const quote = await forkQuote(f, t, 5);
    const supply0 = await mintSupply(f.chain, f.cfg.tokenMint);
    const s = await forkSlice(f, t, 5, quote + 1n, "harbor:v1|test|floor");
    expect(s.result.ok).toBe(false);
    expect(errorName(s.result)).toBe("ExceededSlippage");
    expect(await mintSupply(f.chain, f.cfg.tokenMint)).toBe(supply0);
  });

  it("the desk's market floor (mid, after the pool's fee, less R6's slippage) clears the real pool; without the fee it can't", async () => {
    const spot = dammSpotUsdc(f.pool, f.cfg.usdcMint, 6, f.tokenDecimals);
    const feeBps = Number(f.pool.baseFeeNumerator) / 1e5; // 100 bps on this pool
    const yEff = f.snap.gecko!.y * f.snap.gecko!.quotePriceUsd;
    const slip = r6Slippage(5, yEff, feeBps, DEFAULT_GUARDS).slippageBps;
    const atomic = (x: number) => BigInt(Math.floor(x * 10 ** f.tokenDecimals));
    // The floor as first written, without the fee: the real pool can't meet it.
    const noFee = await forkSlice(f, t, 5, atomic(5 / (spot * (1 + slip / 1e4))), "harbor:v1|test|floor-no-fee");
    expect(errorName(noFee.result)).toBe("ExceededSlippage");
    const ok = await forkSlice(f, t, 5, atomic(marketFloorTokens(5, spot, feeBps, slip)), "harbor:v1|test|floor");
    expect(ok.result.ok).toBe(true);
  });

  it("refuses any pool but the pinned one, and a wrong vault or event authority", async () => {
    expect(errorName((await forkSlice(f, t, 5, 1n, "x", { pool: f.pool.tokenAVault })).result)).toBe("ConstraintAddress");
    expect((await forkSlice(f, t, 5, 1n, "x", { tokenAVault: Keypair.generate().publicKey })).result.ok).toBe(false);
    expect((await forkSlice(f, t, 5, 1n, "x", { eventAuthority: Keypair.generate().publicKey })).result.ok).toBe(false);
  });

  it("anyone may create the burner's token accounts first; initialize still works", async () => {
    const g = await loadFork("programs/harbor-burner/fork/met-usdc.json");
    const squatter = Keypair.generate();
    await g.chain.fund(squatter.publicKey, 1_000_000_000);
    const { burner, usdc, token } = burnerAtas(g.cfg);
    const pre = await g.chain.send(
      [
        createAssociatedTokenAccountIdempotentInstruction(squatter.publicKey, usdc, burner, g.cfg.usdcMint),
        createAssociatedTokenAccountIdempotentInstruction(squatter.publicKey, token, burner, g.cfg.tokenMint),
      ],
      [squatter],
    );
    expect(pre.ok).toBe(true);
    const payer = Keypair.generate();
    await g.chain.fund(payer.publicKey, 1_000_000_000);
    expect((await g.chain.send([burnerInitIx(payer.publicKey, g.cfg)], [payer])).ok).toBe(true);
  });

  it("Squads still caps it and still won't pay the executor", async () => {
    expect(errorName(await rogueProbe(f.chain, t, H))).toBe("SpendingLimitExceeded");
    expect(errorName(await wrongDestinationProbe(f.chain, t, executor.publicKey))).toBe("InvalidDestination");
  });
});

