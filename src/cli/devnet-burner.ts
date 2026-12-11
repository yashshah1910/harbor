// The mainnet buy-and-burn path on a public chain: Harbor's burner, deployed immutable on Solana devnet, buying
// through a Meteora DAMM v2 pool on devnet's DAMM v2 program, paid by a Squads v4 spending limit.
//   npm run devnet:burner            # needs a funded devnet payer in .keys/devnet/payer.json (~0.3 SOL)
// Devnet has no MET, so the pool is a full-range DAMM v2 pool of two test mints created here, priced like
// MET/USDC with its 100 bps fee. Everything else is the code that would run on mainnet. Report: web/data/burner-devnet.json.
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createMintToCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ActivationType, BaseFeeMode, CollectFeeMode, CpAmm, MAX_SQRT_PRICE, MIN_SQRT_PRICE, deriveCustomizablePoolAddress, getBaseFeeParams } from "@meteora-ag/cp-amm-sdk";
import BN from "bn.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devnetChain, explorerTx, loadOrCreateKeypair, programBytes, rateLimited } from "../chain/chain.js";
import { BURNER_PROGRAM_ID, DAMM_V2, burnerAtas, burnerBytes, dammSpotUsdc, decodeDammPool } from "../chain/burner.js";
import { forkQuote, forkSlice, mintSupply, setupBurnerTreasury, type BurnerVenue } from "../chain/fork.js";
import { createMint, errorName, must, rogueProbe, tokenBalance, wrongDestinationProbe } from "../chain/squads.js";
import { sha256Hex } from "../core/hash.js";
import { bold, dim, green, red } from "./common.js";

const RPC = process.env.SOLANA_DEVNET_RPC || "https://api.devnet.solana.com";
const H = 30;
const POOL_USDC = 20_000;
const SPOT = 0.168; // USDC per token, MET/USDC's spot at the fork snapshot
const FEE_BPS = 100;

const payer = loadOrCreateKeypair(".keys/devnet/payer.json");
const chain = devnetChain(payer);
const conn = rateLimited(new Connection(RPC, "confirmed"));
const bal = await chain.lamports(payer.publicKey);
if (bal < 300_000_000) {
  console.log(red(`Devnet payer ${payer.publicKey.toBase58()} has ${bal / 1e9} SOL; it needs ~0.3. Fund it at https://faucet.solana.com.`));
  process.exit(2);
}
const link = (sig: string) => explorerTx(chain, sig);

// 1. The burner must be deployed, immutable, and byte-for-byte the committed build.
const deployed = await programBytes(join(tmpdir(), `harbor-burner-devnet-${Date.now()}.so`), RPC, BURNER_PROGRAM_ID, sha256Hex(burnerBytes())).catch(() => null);
const committed = burnerBytes();
const same = !!deployed && deployed.bytes.length >= committed.length && deployed.bytes.subarray(0, committed.length).equals(committed) && deployed.bytes.subarray(committed.length).every((b) => b === 0);
const progAcct = await conn.getAccountInfo(BURNER_PROGRAM_ID);
const pd = progAcct ? await conn.getAccountInfo(new PublicKey(progAcct.data.subarray(4, 36))) : null;
const immutable = !!pd && pd.data[12] === 0;
console.log(bold(`burner ${BURNER_PROGRAM_ID.toBase58()} on devnet: ${same ? "the committed build" : "NOT the committed build"} (sha256 ${sha256Hex(committed).slice(0, 16)}…), ${immutable ? "immutable" : "UPGRADEABLE"}`));
if (!same || !immutable) process.exit(2);
const damm = await programBytes(join(tmpdir(), `harbor-damm-devnet-${Date.now()}.so`), RPC, DAMM_V2, "");
console.log(dim(`  Meteora DAMM v2 on devnet: sha256 ${damm.sha256.slice(0, 16)}… (devnet's build, not mainnet's 967ff9fb…)`));

// 2. Two test mints and a full-range DAMM v2 pool (created once; later runs reuse it).
const usdcKp = loadOrCreateKeypair(".keys/devnet/burner-usdc.json");
const tokenKp = loadOrCreateKeypair(".keys/devnet/burner-token.json");
const steps: { label: string; signature: string; ok: boolean; error?: string }[] = [];
const note = (label: string, signature: string, ok = true, error?: string) => {
  steps.push({ label, signature, ok, ...(error ? { error } : {}) });
  console.log((ok ? green : red)(`  ${ok ? "✓" : "✗"} ${label}${error ? `: ${error}` : ""}`) + dim(` ${link(signature)}`));
};
for (const kp of [usdcKp, tokenKp])
  if (!(await chain.accountData(kp.publicKey))) {
    await createMint(chain, payer, kp, 6, payer.publicKey);
    console.log(dim(`  created test mint ${kp.publicKey.toBase58()}`));
  }
const tokenA = tokenKp.publicKey; // the token is A and USDC is B, as in MET/USDC
const tokenB = usdcKp.publicKey;
const poolAddr = deriveCustomizablePoolAddress(tokenA, tokenB);
if (!(await chain.accountData(poolAddr))) {
  const amtA = new BN(Math.round((POOL_USDC / SPOT) * 1e6));
  const amtB = new BN(POOL_USDC * 1e6);
  const atas = [tokenA, tokenB].map((m) => getAssociatedTokenAddressSync(m, payer.publicKey));
  must(
    await chain.send(
      [
        ...atas.map((a, i) => createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, a, payer.publicKey, [tokenA, tokenB][i])),
        createMintToCheckedInstruction(tokenA, atas[0], payer.publicKey, BigInt(amtA.toString()), 6),
        createMintToCheckedInstruction(tokenB, atas[1], payer.publicKey, BigInt(amtB.toString()), 6),
      ],
      [payer],
    ),
    "mint pool liquidity",
  );
  const cp = new CpAmm(new Connection(RPC, "confirmed"));
  const { initSqrtPrice, liquidityDelta } = cp.preparePoolCreationParams({ tokenAAmount: amtA, tokenBAmount: amtB, minSqrtPrice: MIN_SQRT_PRICE, maxSqrtPrice: MAX_SQRT_PRICE, collectFeeMode: CollectFeeMode.BothToken });
  const baseFee = getBaseFeeParams({ baseFeeMode: BaseFeeMode.FeeTimeSchedulerLinear, feeTimeSchedulerParam: { startingFeeBps: FEE_BPS, endingFeeBps: FEE_BPS, numberOfPeriod: 0, totalDuration: 0 } });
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
  note("DAMM v2 pool created (full range, 100 bps)", must(r, "create pool").signature);
}
const pool = decodeDammPool((await chain.accountData(poolAddr))!);
const v: BurnerVenue = { chain, cfg: { usdcMint: tokenB, tokenMint: tokenA, pool: poolAddr }, pool, tokenDecimals: 6 };
const spot = dammSpotUsdc(pool, tokenB, 6, 6);
const feeBps = Number(pool.baseFeeNumerator) / 1e5;
console.log(dim(`  pool ${poolAddr.toBase58()}: spot ${spot.toPrecision(6)} test USDC per token, base fee ${feeBps} bps`));

// 3. A treasury whose spending limit pays only the burner.
const stamp = Date.now();
const kp = (name: string) => loadOrCreateKeypair(`.keys/devnet/burner-${name}-${stamp}.json`);
const keys = { members: [kp("member1"), kp("member2")] as [Keypair, Keypair], createKey: kp("create"), executor: kp("executor"), usdcMint: usdcKp, tokenMint: tokenKp, limitCreateKey: kp("limit") };
const setup = await setupBurnerTreasury(v, payer, keys, H, "burner-devnet", async (vaultUsdc, vaultPda) => {
  must(
    await chain.send(
      [createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, vaultUsdc, vaultPda, tokenB), createMintToCheckedInstruction(tokenB, vaultUsdc, payer.publicKey, 100_000_000n, 6)],
      [payer],
    ),
    "fund vault",
  );
});
for (const s of setup.signatures) note(s.label, s.signature);
const t = setup.treasury;
const { burner } = burnerAtas(v.cfg);

// 4. One slice, signed by the executor alone: spendingLimitUse → burner → DAMM v2 swap → burn → memo.
const size = 5;
const quote = await forkQuote(v, t, size);
const minOut = (quote * 995n) / 1000n;
const supply0 = await mintSupply(chain, tokenA);
// Harbor's model on the pool's own USDC reserve: a full-range DAMM v2 pool is a constant-product pool.
const yUsd = Number(await tokenBalance(chain, pool.tokenBVault)) / 1e6;
const modelBps = ((1 + size / yUsd) / (1 - feeBps / 1e4) - 1) * 1e4;
const s = await forkSlice(v, t, size, minOut, `harbor:v1|m=burner-devnet|s=devnet-1|a=BUY|usd=${size.toFixed(2)}|e=-`);
note(`slice: $${s.usdcSpent.toFixed(2)} out of the vault, ${s.bought.toFixed(4)} tokens bought from the pool and ${s.supplyBurned.toFixed(4)} burned`, must(s.result, "slice").signature);
const vsSpot = (s.fillPrice / spot - 1) * 1e4;
console.log(dim(`    fill ${vsSpot.toFixed(1)} bps over the pool's spot against ${modelBps.toFixed(1)} modeled (fee ${feeBps} bps); supply ${supply0} → ${await mintSupply(chain, tokenA)}`));

// 5. The refusals, each sent without preflight so the failed transaction is onchain.
const high = await forkSlice(v, t, size, (await forkQuote(v, t, size)) + 1n, "harbor:v1|burner-devnet|too-high-floor", {}, { skipPreflight: true });
note(`a floor above what the pool gives fails the whole slice`, high.result.signature, !high.result.ok, errorName(high.result));
const other = await forkSlice(v, t, size, 1n, "harbor:v1|burner-devnet|other-pool", { pool: pool.tokenAVault }, { skipPreflight: true });
note(`any pool but the pinned one is refused`, other.result.signature, !other.result.ok, errorName(other.result));
const rogue = await rogueProbe(chain, t, H);
note(`more than the cap left is refused by Squads`, rogue.signature, !rogue.ok, errorName(rogue));
const self = await wrongDestinationProbe(chain, t, keys.executor.publicKey);
note(`paying the executor is refused by Squads`, self.signature, !self.ok, errorName(self));

mkdirSync("web/data", { recursive: true });
const report = {
  at: new Date().toISOString(),
  cluster: "devnet",
  burner: { id: BURNER_PROGRAM_ID.toBase58(), sha256: sha256Hex(committed), matchesCommittedBuild: same, immutable },
  dammV2: { id: DAMM_V2.toBase58(), sha256: damm.sha256 },
  pool: { address: poolAddr.toBase58(), tokenMint: tokenA.toBase58(), usdcMint: tokenB.toBase58(), spotUsdc: spot, baseFeeBps: feeBps, note: `test mints; full range; seeded at ${POOL_USDC} test USDC and ${SPOT} USDC per token` },
  treasury: { multisig: t.multisigPda.toBase58(), vault: t.vaultPda.toBase58(), spendingLimit: t.spendingLimitPda.toBase58(), executor: keys.executor.publicKey.toBase58(), burner: burner.toBase58(), hardCapUsd: H },
  slice: { sizeUsd: size, quote: quote.toString(), minOut: minOut.toString(), usdcSpent: s.usdcSpent, bought: s.bought, supplyBurned: s.supplyBurned, poolUsdcIn: s.poolUsdcIn, fillPrice: s.fillPrice, fillVsSpotBps: vsSpot, modeledBps: modelBps },
  steps,
};
writeFileSync("web/data/burner-devnet.json", JSON.stringify(report, null, 1) + "\n");
console.log(dim("  report → web/data/burner-devnet.json"));
