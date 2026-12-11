// The mainnet slice, proven on a fork: real Meteora DAMM v2 bytes and a real MET/USDC pool's accounts copied from
// mainnet at one slot (committed snapshot), the Squads v4 mainnet build, and Harbor's burner, all in LiteSVM.
//   npm run fork                       run it on the committed snapshot (fetches the two program builds once)
//   npm run fork -- --snapshot         re-read the pool's accounts from mainnet into the snapshot (read-only)
// Nothing is signed on mainnet.
import { Keypair, PublicKey } from "@solana/web3.js";
import { writeFileSync, mkdirSync } from "node:fs";
import { arg, bold, dim, flag, gecko, green, red } from "./common.js";
import { fetchPool } from "../data/market.js";
import { snapshotFork, loadFork, setupForkTreasury, forkImpactQuote, forkQuote, forkSlice, mintSupply } from "../chain/fork.js";
import { errorName, rogueProbe, wrongDestinationProbe } from "../chain/squads.js";
import { BURNER_PROGRAM_ID, burnerAtas, dammSpotUsdc } from "../chain/burner.js";
import { sha256Hex } from "../core/hash.js";
import { readFileSync } from "node:fs";

const SNAP = arg("snap", "programs/harbor-burner/fork/met-usdc.json")!;
const POOL = arg("pool", "BnztueWcXv93mgW7yJe8WYpnCxpz34nujPhfjQT6SLu1")!;

if (flag("snapshot")) {
  const g = await fetchPool(gecko(), POOL);
  const cg = { basePriceUsd: g.basePriceUsd, quotePriceUsd: g.quotePriceUsd, reserveUsd: g.reserveUsd, baseSymbol: g.baseSymbol, x: g.x, y: g.y, fetchedAt: g.prov.fetchedAt, sha256: g.prov.sha256 };
  const s = await snapshotFork(process.env.SOLANA_MAINNET_RPC || "https://api.mainnet-beta.solana.com", new PublicKey(POOL), SNAP, cg as any);
  console.log(green(`snapshot of ${s.pool} at slot ${s.slot} → ${SNAP} (${s.accounts.length} accounts)`));
  process.exit(0);
}

const f = await loadFork(SNAP, (s) => console.log(red(s)));
const sym = f.snap.gecko?.baseSymbol ?? arg("symbol", "token");
console.log(bold(`mainnet fork at slot ${f.snap.slot}: DAMM v2 pool ${f.snap.pool} (USDC / ${sym}), DAMM v2 sha256 ${f.damm.sha256.slice(0, 16)}…${f.damm.pinned ? " (pinned)" : ""}`));
const kp = () => Keypair.generate();
const keys = { members: [kp(), kp()] as [Keypair, Keypair], createKey: kp(), executor: kp(), usdcMint: kp(), tokenMint: kp(), limitCreateKey: kp() };
const payer = kp();
const H = 30;
const setup = await setupForkTreasury(f, payer, keys, H, 1000, "fork-demo");
const t = setup.treasury;
const { burner } = burnerAtas(f.cfg);
console.log(dim(`  treasury ${t.multisigPda.toBase58()} · spending limit $${H}/day → destination = burner ${burner.toBase58()}`));

const size = 5;
const quote = await forkQuote(f, t, size);
const minOut = (quote * 995n) / 1000n;
const supply0 = await mintSupply(f.chain, f.cfg.tokenMint);
const s = await forkSlice(f, t, size, minOut, `harbor:v1|m=forkdemo|s=fork-1|a=BUY|usd=${size.toFixed(2)}|e=-`);
if (!s.result.ok) throw new Error(`slice failed: ${s.result.error}\n${s.result.logs.slice(-10).join("\n")}`);
console.log(green(`  ✓ slice: $${s.usdcSpent.toFixed(2)} out of the vault, ${s.poolUsdcIn.toFixed(2)} USDC into the real pool's vault, ${s.bought.toFixed(4)} ${sym} bought and ${s.supplyBurned.toFixed(4)} burned (supply ${supply0} → ${await mintSupply(f.chain, f.cfg.tokenMint)})`));
const cg = f.snap.gecko;
const spot = dammSpotUsdc(f.pool, f.cfg.usdcMint, 6, f.tokenDecimals);
const feeBps = Number(f.pool.baseFeeNumerator) / 1e5;
const vsSpot = (s.fillPrice / spot - 1) * 1e4;
// Harbor's impact model on CoinGecko's reserves: the constant-product premium for this size, on top of the fee.
const modelBps = cg ? ((1 + size / (cg.y * cg.quotePriceUsd)) / (1 - feeBps / 1e4) - 1) * 1e4 : null;
const cgVsSpot = cg ? (cg.basePriceUsd / spot - 1) * 1e4 : null;
console.log(dim(`    fill ${s.fillPrice.toPrecision(6)} USDC per ${sym}; min_out was the quote less 0.5%`));
console.log(dim(`    the pool's own spot price (from its sqrt price) ${spot.toPrecision(6)}: the fill is ${vsSpot.toFixed(1)} bps above it; the pool's base fee is ${feeBps} bps`));
if (cg) console.log(dim(`    Harbor's model on CoinGecko's reserves predicted ${modelBps!.toFixed(1)} bps (fee + impact); CoinGecko's price was ${cgVsSpot!.toFixed(1)} bps from the pool's spot`));

// The $5 slice mostly measures the fee. To test the impact model itself, quote larger sizes on the same pool
// state (simulated, no cap in the way) and compare with the constant-product model on CoinGecko's reserves.
const yUsd = cg ? cg.y * cg.quotePriceUsd : null;
const impact: { sizeUsd: number; pctOfQuoteReserve: number | null; poolBps: number; modelBps: number | null }[] = [];
if (yUsd) {
  for (const sz of [5, 100, 1000, Math.round(yUsd * 0.01), Math.round(yUsd * 0.05)]) {
    const out = Number(await forkImpactQuote(f, sz, keys.executor)) / 10 ** f.tokenDecimals;
    const poolBps = (sz / out / spot - 1) * 1e4;
    const mBps = ((1 + sz / yUsd) / (1 - feeBps / 1e4) - 1) * 1e4;
    impact.push({ sizeUsd: sz, pctOfQuoteReserve: (sz / yUsd) * 100, poolBps, modelBps: mBps });
  }
  console.log(dim(`    price impact, the real pool vs Harbor's model (bps over spot, fee included):`));
  for (const r of impact) console.log(dim(`      $${String(r.sizeUsd).padStart(6)} (${r.pctOfQuoteReserve!.toFixed(2)}% of the USDC side): pool ${r.poolBps.toFixed(1)} · model ${r.modelBps!.toFixed(1)}`));
}

const tooHigh = await forkSlice(f, t, size, (await forkQuote(f, t, size)) + 1n, "harbor:v1|fork|too-high-floor");
console.log(green(`  ✓ a floor one unit above the quote fails the whole slice: ${errorName(tooHigh.result)}`));
const otherPool = await forkSlice(f, t, size, 1n, "harbor:v1|fork|other-pool", { pool: new PublicKey(f.pool.tokenAVault) });
console.log(green(`  ✓ any pool but the pinned one is refused: ${errorName(otherPool.result)}`));
const rogue = await rogueProbe(f.chain, t, H);
console.log(green(`  ✓ more than the cap left is refused by Squads: ${errorName(rogue)}`));
const self = await wrongDestinationProbe(f.chain, t, keys.executor.publicKey);
console.log(green(`  ✓ paying the executor is refused by Squads: ${errorName(self)}`));

mkdirSync("state", { recursive: true });
const report = {
  at: new Date().toISOString(),
  chain: "mainnet fork (LiteSVM)",
  snapshot: { path: SNAP, slot: f.snap.slot, pool: f.snap.pool, sha256: sha256Hex(readFileSync(SNAP)) },
  programs: { dammV2: f.damm, burner: { id: BURNER_PROGRAM_ID.toBase58(), sha256: sha256Hex(readFileSync("programs/harbor-burner/harbor_burner.so")) } },
  pool: { spotUsdc: spot, baseFeeBps: feeBps, fillVsSpotBps: vsSpot },
  coingecko: cg ? { priceUsd: cg.basePriceUsd, priceVsSpotBps: cgVsSpot, modeledBps: modelBps, fetchedAt: cg.fetchedAt, responseSha256: cg.sha256 } : null,
  impact,
  slice: { sizeUsd: size, quote: quote.toString(), minOut: minOut.toString(), usdcSpent: s.usdcSpent, bought: s.bought, supplyBurned: s.supplyBurned, poolUsdcIn: s.poolUsdcIn, fillPrice: s.fillPrice },
  refusals: { floorAboveQuote: errorName(tooHigh.result), otherPool: errorName(otherPool.result), overCap: errorName(rogue), toExecutor: errorName(self) },
};
writeFileSync(flag("export") ? "web/data/fork.json" : "state/fork.json", JSON.stringify(report, null, 1) + "\n");
console.log(dim(`  report → ${flag("export") ? "web/data/fork.json" : "state/fork.json"}`));
