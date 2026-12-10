// Step 1: select the pre-registered universe (once; written to prereg/universe.json and committed).
// Step 2: fetch each pool's 5-minute candles (warm-up + window + 1 day) and today's reserves.
// Works keyless (public API, 180 days of history), faster with a CoinGecko key.
//   npm run backtest:fetch
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { activeWarmupDays, bandOrders, fetchCandidates, selectUniverse, type Plan, type Selected } from "../backtest/universe.js";
import { fetchCandleRange, fetchPool } from "../data/market.js";
import { canonicalJson, sha256Hex } from "../core/hash.js";
import { GeckoClient } from "../data/gecko.js";
import { dim, green } from "./common.js";

const plan: Plan & Record<string, any> = JSON.parse(readFileSync("prereg/plan.json", "utf8"));
// Responses are cached on disk (data/backtest/http-cache, gitignored), so an interrupted fetch resumes
// without repeating calls. The cache holds whole responses with their provenance.
const g = GeckoClient.fromEnv(process.env, { log: (s) => console.error(dim(s)), cacheDir: "data/backtest/http-cache" });
const log = (s: string) => console.log(dim(s));
const UNIVERSE = "prereg/universe.json";
const start = Date.parse(plan.windowStart) / 1000 - plan.warmupDays * 86400;
const end = Date.parse(plan.windowEnd) / 1000 + 86400;
mkdirSync("data/backtest/pools", { recursive: true });

/** Fetches (or reads from data/backtest/pools) a pool's snapshot and 5-minute candles over warm-up + window + 1 day. */
async function poolData(p: Selected, label: string): Promise<{ candles: { t: number; v: number }[] } | null> {
  const path = `data/backtest/pools/${p.address}.json`;
  if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
  try {
    const snap = await fetchPool(g, p.address);
    const { candles, provs } = await fetchCandleRange(g, p.address, "minute", 5, start, end);
    const data = { meta: p, snapshot: snap, candles, provenance: provs.map((x) => ({ endpoint: x.endpoint, params: x.params, fetchedAt: x.fetchedAt, sha256: x.sha256 })) };
    writeFileSync(path, JSON.stringify(data));
    console.log(`${label} ${p.name} (${p.band}): ${candles.length} candles, ${provs.length} calls`);
    return data;
  } catch (e) {
    console.log(`${label} ${p.name}: FAILED ${(e as Error).message.slice(0, 200)}`);
    return null;
  }
}

if (!existsSync(UNIVERSE)) {
  console.log(`Selecting the universe (tier: ${g.tier})…`);
  // Amendment 2 keeps the first selection's dex listings (prereg/universe-v1.json + its candidate rows).
  const priorPath = "prereg/candidates-v1.json";
  const v1 = existsSync("prereg/universe-v1.json") ? JSON.parse(readFileSync("prereg/universe-v1.json", "utf8")) : null;
  const prior =
    v1 && existsSync(priorPath)
      ? { candidates: JSON.parse(readFileSync(priorPath, "utf8")), provs: v1.listingProvenance }
      : undefined;
  if (prior && sha256Hex(canonicalJson(prior.candidates)) !== v1.candidatesSha256) throw new Error("prereg/candidates-v1.json does not match the hash in prereg/universe-v1.json");
  const { candidates, provs } = await fetchCandidates(g, plan, log, prior);
  let selected: Selected[];
  const draws: { address: string; name: string; band: string; rank: string; activeWarmupDays: number | null; outcome: string }[] = [];
  if (plan.amendment4) {
    // Amendment 4: walk each band's hash order; a pool that traded on fewer than minActiveWarmupDays of the
    // 28 days before the window was not a market a desk would have been running at the window start, and the
    // next pool in the order replaces it. Every draw and its outcome is recorded below.
    const a4 = plan.amendment4;
    selected = [];
    for (const { band, order } of bandOrders(candidates, plan)) {
      let n = 0;
      for (const [k, p] of order.entries()) {
        if (n >= band.count || k >= a4.maxDrawsPerBand) break;
        const d = await poolData(p, `[${band.name} draw ${k + 1}]`);
        const days = d ? activeWarmupDays(d.candles, Date.parse(plan.windowStart) / 1000, plan.warmupDays) : null;
        const forced = (band.forced ?? []).includes(p.address);
        const ok = d !== null && (forced || (days ?? 0) >= a4.minActiveWarmupDays);
        draws.push({ address: p.address, name: p.name, band: band.name, rank: p.rank, activeWarmupDays: days, outcome: d === null ? "fetch failed" : ok ? "selected" : `skipped: traded on ${days} of ${plan.warmupDays} warm-up days` });
        if (ok) {
          selected.push(p);
          n++;
        }
      }
      log(`${band.name}: ${n}/${band.count} after ${draws.filter((x) => x.band === band.name).length} draws (${order.length} eligible)`);
    }
  } else selected = selectUniverse(candidates, plan);
  writeFileSync(
    UNIVERSE,
    JSON.stringify(
      {
        selectedAt: new Date().toISOString(),
        tier: g.tier,
        seed: plan.seed,
        candidates: candidates.length,
        candidatesSha256: sha256Hex(canonicalJson(candidates)),
        listingProvenance: provs.map((p) => ({ endpoint: p.endpoint, params: p.params, fetchedAt: p.fetchedAt, sha256: p.sha256 })),
        selected,
        draws,
      },
      null,
      1,
    ),
  );
  mkdirSync("data/backtest", { recursive: true });
  // The candidate rows are committed next to the universe, so anyone can re-run the selection rule on them.
  writeFileSync("prereg/candidates.json", JSON.stringify(candidates));
  console.log(green(`Selected ${selected.length} pools from ${candidates.length} candidate rows → ${UNIVERSE}`));
}

const uni: { selected: Selected[] } = JSON.parse(readFileSync(UNIVERSE, "utf8"));
for (const [i, p] of uni.selected.entries()) await poolData(p, `[${i + 1}/${uni.selected.length}]`);
console.log(green(`done · ${g.calls} CoinGecko calls`));
