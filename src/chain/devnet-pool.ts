// A full-range Meteora DAMM v2 pool of two test mints on devnet's DAMM v2 program, for the burner to buy from.
// Devnet has none of the mandate's tokens, so the pool is made here, priced and fee'd like the live pool; the
// burner, the Squads spending limit and DAMM v2 itself are the same programs the mainnet path uses.
import { Connection, Keypair } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createMintToCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ActivationType, BaseFeeMode, CollectFeeMode, CpAmm, MAX_SQRT_PRICE, MIN_SQRT_PRICE, deriveCustomizablePoolAddress, getBaseFeeParams } from "@meteora-ag/cp-amm-sdk";
import BN from "bn.js";
import type { Chain } from "./chain.js";
import { createMint, must } from "./squads.js";

export interface DevnetPoolSpec {
  /** Test USDC seeded into the pool, and the token's price in USDC. */
  poolUsdc: number;
  priceUsdc: number;
  feeBps: number;
  tokenDecimals: number;
}

/**
 * Creates the two test mints (6-decimal USDC, the token at `tokenDecimals`) and the pool if they don't exist yet;
 * later runs reuse them. Returns the pool's address and the signature that created it, if this call did.
 */
export async function ensureDevnetDammPool(chain: Chain, rpc: string, payer: Keypair, usdcKp: Keypair, tokenKp: Keypair, spec: DevnetPoolSpec) {
  const created: { label: string; signature: string }[] = [];
  for (const [kp, dec] of [
    [usdcKp, 6],
    [tokenKp, spec.tokenDecimals],
  ] as const)
    if (!(await chain.accountData(kp.publicKey))) await createMint(chain, payer, kp, dec, payer.publicKey);
  const tokenA = tokenKp.publicKey; // the token is A and USDC is B, as in MET/USDC
  const tokenB = usdcKp.publicKey;
  const pool = deriveCustomizablePoolAddress(tokenA, tokenB);
  if (await chain.accountData(pool)) return { pool, tokenA, tokenB, created };
  const amtA = new BN(Math.round((spec.poolUsdc / spec.priceUsdc) * 10 ** spec.tokenDecimals).toString());
  const amtB = new BN(Math.round(spec.poolUsdc * 1e6).toString());
  const atas = [tokenA, tokenB].map((m) => getAssociatedTokenAddressSync(m, payer.publicKey));
  must(
    await chain.send(
      [
        ...atas.map((a, i) => createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, a, payer.publicKey, [tokenA, tokenB][i])),
        createMintToCheckedInstruction(tokenA, atas[0], payer.publicKey, BigInt(amtA.toString()), spec.tokenDecimals),
        createMintToCheckedInstruction(tokenB, atas[1], payer.publicKey, BigInt(amtB.toString()), 6),
      ],
      [payer],
    ),
    "mint pool liquidity",
  );
  const cp = new CpAmm(new Connection(rpc, "confirmed"));
  const { initSqrtPrice, liquidityDelta } = cp.preparePoolCreationParams({ tokenAAmount: amtA, tokenBAmount: amtB, minSqrtPrice: MIN_SQRT_PRICE, maxSqrtPrice: MAX_SQRT_PRICE, collectFeeMode: CollectFeeMode.BothToken });
  const baseFee = getBaseFeeParams({ baseFeeMode: BaseFeeMode.FeeTimeSchedulerLinear, feeTimeSchedulerParam: { startingFeeBps: spec.feeBps, endingFeeBps: spec.feeBps, numberOfPeriod: 0, totalDuration: 0 } });
  const positionNft = Keypair.generate();
  const { tx } = await cp.createCustomPool({
    payer: payer.publicKey,
    creator: payer.publicKey,
    positionNft: positionNft.publicKey,
    tokenAMint: tokenA,
    tokenBMint: tokenB,
    tokenAAmount: amtA,
    tokenBAmount: amtB,
    sqrtMinPrice: MIN_SQRT_PRICE,
    sqrtMaxPrice: MAX_SQRT_PRICE,
    liquidityDelta,
    initSqrtPrice,
    poolFees: { baseFee, compoundingFeeBps: 0, padding: 0, dynamicFee: null },
    hasAlphaVault: false,
    activationType: ActivationType.Timestamp,
    collectFeeMode: CollectFeeMode.BothToken,
    activationPoint: null,
    tokenAProgram: TOKEN_PROGRAM_ID,
    tokenBProgram: TOKEN_PROGRAM_ID,
  });
  const r = await chain.send(tx.instructions, [payer, positionNft]);
  created.push({ label: `DAMM v2 pool created (full range, ${spec.feeBps} bps)`, signature: must(r, "create pool").signature });
  return { pool, tokenA, tokenB, created };
}
