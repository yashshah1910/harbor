// How good is the impact model? For each watched pool and a ladder of sizes, compare the
// constant-product premium Harbor computes from CoinGecko reserves with what Jupiter would
// actually give, both on that pool's venue alone (direct route) and on the best route.
// Read-only: quotes only, nothing is signed.
//   npm run calibrate                     # PUMP/USDC plus up to 5 live pools of prereg/universe.json
//   npm run calibrate -- --pools <a,b>
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpmmBuy } from "../core/impact.js";
import { median } from "../core/stats.js";
import { demoMandate } from "../core/mandate.js";
import { fetchPool } from "../data/market.js";
import { jupiterQuote } from "../data/jupiter.js";
import { sleep } from "../data/gecko.js";
import { arg, bold, dim, gecko } from "./common.js";

const g = gecko();
const USD_SIZES = [10, 100, 1000, 10000];
const FEE_BPS = 30;
// Jupiter's venue labels for the two constant-product dexes in the universe.
const JUP_DEX: Record<string, string> = { pumpswap: "Pump.fun Amm", "meteora-damm-v2": "Meteora DAMM v2" };
const QUOTE_DECIMALS: Record<string, number> = { So11111111111111111111111111111111111111112: 9, EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 6 };

function poolsToCheck(): string[] {
  const given = arg("pools");
  if (given) return given.split(",").map((s) => s.trim()).filter(Boolean);
  const out = [demoMandate().pool];
  if (existsSync("prereg/universe.json"))
    for (const p of JSON.parse(readFileSync("prereg/universe.json", "utf8")).selected ?? []) if (!p.dead && !out.includes(p.address)) out.push(p.address);
  return out.slice(0, 6);
}

async function tokenDecimals(mint: string): Promise<number | null> {
  try {
    const f = await g.get(`/networks/solana/tokens/${mint}`, {});
    const d = f.data?.data?.attributes?.decimals;
    return d === undefined || d === null ? null : Number(d);
  } catch {
    return null;
  }
}

interface Row {
  pool: string;
  name: string;
  dex: string;
  sizeUsd: number;
  depthUsd: number;
  modelBps: number;
  directBps: number | null;
  bestBps: number | null;
  errDirectBps: number | null;
  errBestBps: number | null;
  directRoute: string | null;
  bestRoute: string | null;
}

const rows: Row[] = [];
const key = process.env.JUPITER_API_KEY || undefined;
for (const addr of poolsToCheck()) {
  let pool;
  try {
    pool = await fetchPool(g, addr);
  } catch (e) {
    console.log(dim(`${addr}: ${(e as Error).message.slice(0, 120)}`));
    continue;
  }
  const qDec = QUOTE_DECIMALS[pool.quoteMint];
  const tokenDec = await tokenDecimals(pool.baseMint);
  if (qDec === undefined || tokenDec === null || !(pool.quotePriceUsd > 0) || !(pool.x > 0 && pool.y > 0)) {
    console.log(dim(`${pool.name}: quote token not SOL/USDC, decimals unknown or empty reserves; skipped`));
    continue;
  }
  const depthUsd = pool.y * pool.quotePriceUsd;
  for (const sizeUsd of USD_SIZES) {
    const q = sizeUsd / pool.quotePriceUsd; // in quote units
    const model = cpmmBuy(q, pool.x, pool.y, FEE_BPS);
    const amount = BigInt(Math.floor(q * 10 ** qDec));
    const direct = await jupiterQuote(pool.quoteMint, pool.baseMint, amount, 300, key, fetch, {
      onlyDirectRoutes: "true",
      ...(JUP_DEX[pool.dex] ? { dexes: JUP_DEX[pool.dex] } : {}),
    });
    await sleep(1100);
    const best = await jupiterQuote(pool.quoteMint, pool.baseMint, amount, 300, key);
    await sleep(1100);
    const prem = (out: bigint | undefined) => (out && out > 0n ? (q / (Number(out) / 10 ** tokenDec) / model.mid - 1) * 1e4 : null);
    const modelBps = model.premiumAllIn * 1e4;
    const directBps = prem(direct?.outAmount);
    const bestBps = prem(best?.outAmount);
    rows.push({
      pool: addr,
      name: pool.name,
      dex: pool.dex,
      sizeUsd,
      depthUsd,
      modelBps,
      directBps,
      bestBps,
      errDirectBps: directBps === null ? null : modelBps - directBps,
      errBestBps: bestBps === null ? null : modelBps - bestBps,
      directRoute: direct?.route ?? null,
      bestRoute: best?.route ?? null,
    });
    const f = (x: number | null) => (x === null ? "    n/a" : x.toFixed(1).padStart(7));
    console.log(`${bold(pool.name.padEnd(16))} $${String(sizeUsd).padEnd(6)} model ${f(modelBps)} bps · Jupiter direct ${f(directBps)} · best ${f(bestBps)} ${dim(best?.route ?? "")}`);
  }
}

const errs = (k: "errDirectBps" | "errBestBps") => rows.map((r) => r[k]).filter((x): x is number => x !== null);
const summary = {
  generatedAt: new Date().toISOString(),
  note: "premium = average price paid / pool mid − 1, fee included. err = model − Jupiter (positive: the model is more pessimistic than the quote).",
  feeBpsAssumed: FEE_BPS,
  n: rows.length,
  medianAbsErrDirectBps: errs("errDirectBps").length ? median(errs("errDirectBps").map(Math.abs)) : null,
  medianAbsErrBestBps: errs("errBestBps").length ? median(errs("errBestBps").map(Math.abs)) : null,
  medianErrDirectBps: errs("errDirectBps").length ? median(errs("errDirectBps")) : null,
  rows,
};
mkdirSync("results", { recursive: true });
writeFileSync("results/calibration.json", JSON.stringify(summary, null, 1));
mkdirSync("web/data", { recursive: true });
writeFileSync("web/data/calibration.json", JSON.stringify(summary));
console.log(`\nmedian |model − Jupiter direct| ${summary.medianAbsErrDirectBps?.toFixed(1) ?? "n/a"} bps · vs best route ${summary.medianAbsErrBestBps?.toFixed(1) ?? "n/a"} bps (${rows.length} sizes) → results/calibration.json`);
console.log(dim("Quotes by Jupiter (read-only) · reserves by CoinGecko API"));
