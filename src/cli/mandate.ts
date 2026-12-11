// Build a mandate for your own token from live CoinGecko data, and check it can be spent before anyone signs.
//   npm run mandate -- --token <mint> --budget 500            # prints the mandate and the pre-trade check
//   npm run mandate -- --token <mint> --budget 500 --write    # also writes mandate.json (tick/desk/verify read it)
//   npm run mandate -- --token <mint> --budget 500 --pool <address>
// Harbor's impact model is exact for constant-product pools, so it picks the token's deepest PumpSwap or
// Meteora DAMM v2 pool quoted in SOL or USDC.
import { existsSync, writeFileSync } from "node:fs";
import { demoMandate, mandateHash, validateMandate, type Mandate } from "../core/mandate.js";
import { feasibility } from "../core/feasibility.js";
import { adtv } from "../core/stats.js";
import { fetchCandles, fetchTokenInfo, fetchTokenPools, parsePool } from "../data/market.js";
import { arg, bold, dim, flag, gecko, green, red, usd, yellow } from "./common.js";

const mint = arg("token");
const budget = Number(arg("budget", "100"));
if (!mint || !(budget > 0)) {
  console.log("usage: npm run mandate -- --token <mint> --budget <usd per day> [--pool <address>] [--write]");
  process.exit(2);
}
const g = gecko();
const CPMM = new Set(["pumpswap", "meteora-damm-v2"]);
const QUOTES: Record<string, string> = { So11111111111111111111111111111111111111112: "SOL", EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC" };

const pools = await fetchTokenPools(g, mint);
const wanted = arg("pool");
const candidates = pools.filter((p) => p.baseMint === mint && QUOTES[p.quoteMint] && CPMM.has(p.dex)).sort((a, b) => b.reserveUsd - a.reserveUsd);
const listed = wanted ? pools.find((p) => p.address === wanted) : candidates[0];
if (!listed) {
  console.log(red(`No PumpSwap or Meteora DAMM v2 pool with ${mint} as the base token and SOL/USDC as the quote.`));
  console.log(dim(`Pools CoinGecko lists for this token: ${pools.map((p) => `${p.name} (${p.dex})`).join(", ") || "none"}`));
  process.exit(1);
}
// The token-pools listing has no reserve split; read the chosen pool itself (with composition and its fee).
const pf = await g.get(`/networks/solana/pools/${listed.address}`, { include: "base_token,quote_token,dex", include_composition: "true" });
const pool = parsePool(pf);
const feePct = Number(pf.data?.data?.attributes?.pool_fee_percentage);
// The fee drives the impact model and R6. CoinGecko doesn't list it for every pool; for a Meteora DAMM v2 pool,
// read the base fee from the pool account itself (read-only), rather than assume one.
let poolFeeBps = 30;
let feeSource = "assumed (CoinGecko lists no fee for this pool)";
if (Number.isFinite(feePct) && feePct > 0) {
  poolFeeBps = Math.round(feePct * 100);
  feeSource = "CoinGecko";
} else if (pool.dex === "meteora-damm-v2") {
  const { Connection, PublicKey } = await import("@solana/web3.js");
  const { decodeDammPool } = await import("../chain/burner.js");
  const acct = await new Connection(process.env.SOLANA_MAINNET_RPC || "https://api.mainnet-beta.solana.com", "confirmed").getAccountInfo(new PublicKey(pool.address));
  if (acct) {
    poolFeeBps = Number(decodeDammPool(Buffer.from(acct.data)).baseFeeNumerator) / 1e5;
    feeSource = "the pool account's base fee (Solana mainnet)";
  }
}
if (!CPMM.has(pool.dex)) console.log(yellow(`warning: ${pool.dex} is not constant-product; the impact model and R6 will be approximate.`));

const tok = await g.get(`/networks/solana/tokens/${mint}`, {});
const decimals = Number(tok.data?.data?.attributes?.decimals);
const symbol = String(tok.data?.data?.attributes?.symbol ?? pool.baseSymbol);
const info = (await fetchTokenInfo(g, mint)).info;
const h1 = await fetchCandles(g, pool.address, "hour", 1, { limit: 1000 });
const now = Math.floor(Date.now() / 1000);
const adtv28 = adtv(h1.candles, 3600, now, 28);
const yEff = pool.y * (Number.isFinite(pool.quotePriceUsd) ? pool.quotePriceUsd : 1);

const m: Mandate = demoMandate({
  name: `${symbol.toLowerCase()}-buyback`,
  token: { mint, symbol, decimals },
  pool: pool.address,
  poolFeeBps,
  dailyBudgetUsd: budget,
  hardCapUsd: Math.round((1 + 0.5) * budget * 1e6) / 1e6,
  // The multisig approves the authorities as they are today; any change later pauses the desk (R5).
  // Unknown authorities are recorded as "unknown" (never assumed "no"), and --write refuses them below.
  tokenSafety: { mintAuthority: info.mintAuthority ?? "unknown", freezeAuthority: info.freezeAuthority ?? "unknown" },
});
const problems = validateMandate(m);
if (problems.length) {
  console.log(red(`invalid mandate: ${problems.join("; ")}`));
  process.exit(1);
}

console.log(bold(`${symbol} buyback mandate`) + dim(` · ${pool.name} on ${pool.dex} · ${pool.address}`));
console.log(`  reserve ${usd(pool.reserveUsd)} (quote side ${usd(yEff)}) · 28-day median volume ${usd(adtv28)}/day · fee ${m.poolFeeBps} bps (${feeSource})`);
console.log(`  budget ${usd(budget)}/day · onchain cap H ${usd(m.hardCapUsd)}/day · carry up to ${usd(m.carryCap * budget)}`);
if (info.mintAuthority && info.mintAuthority !== "no") console.log(yellow(`  note: mint authority is set (${info.mintAuthority}); buying back a token whose supply can still grow is the treasury's call`));
if (info.freezeAuthority && info.freezeAuthority !== "no") console.log(yellow(`  note: freeze authority is set (${info.freezeAuthority})`));

const f = feasibility(m, { adtv28, yEff });
const color = f.verdict === "ok" ? green : f.verdict === "tight" ? yellow : red;
console.log(`\n${bold("Pre-trade check")} ${color(f.verdict.toUpperCase())}`);
console.log(`  budget = ${(f.budgetShareOfAdtv * 100).toFixed(2)}% of daily volume (cap ${(m.participationDay * 100).toFixed(0)}% → at most ${usd(f.maxDailyByParticipation)}/day)`);
console.log(`  largest slice under the ${m.impactMaxBps} bps impact cap: ${usd(f.maxSliceByImpact)}`);
console.log(`  typical slice ${usd(f.typicalSlice)} · ~${f.slicesPerDay.toFixed(0)} a day · modeled premium ${f.typicalPremiumBps.toFixed(1)} bps incl. fee`);
for (const msg of f.messages) console.log(color(`  ${msg}`));

console.log(`\n${bold("Squads spending limit to propose")} (config transaction, approved by the multisig):`);
console.log(`  amount ${usd(m.hardCapUsd)} · period Day · mint USDC · members [executor key] · destinations [venue pool] · memo harbor:mandate:${mandateHash(m)}`);

if (flag("write")) {
  if (m.tokenSafety.mintAuthority === "unknown" || m.tokenSafety.freezeAuthority === "unknown") {
    console.log(red("\nCoinGecko returned no mint/freeze authority for this token, so R5 has no baseline; not writing mandate.json"));
    process.exit(1);
  }
  const out = arg("out", "mandate.json")!;
  if (existsSync(out) && !flag("force")) {
    console.log(red(`\n${out} exists; pass --force to replace it`));
    process.exit(1);
  }
  writeFileSync(out, JSON.stringify(m, null, 2) + "\n");
  console.log(green(`\nwrote ${out} (hash ${mandateHash(m).slice(0, 16)}…).${out === "mandate.json" ? " npm run tick / desk / verify now use it." : ` Pass --mandate ${out} to tick / desk.`}`));
} else console.log(dim("\n(pass --write to save it as mandate.json)"));
console.log(dim("Data by CoinGecko API"));
