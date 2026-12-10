// Step 1: select the pre-registered universe (once; written to prereg/universe.json and committed).
// Step 2: fetch each pool's 5-minute candles (warm-up + window + 1 day) and today's reserves.
// Works keyless (public API, 180 days of history), faster with a CoinGecko key.
//   npm run backtest:fetch
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fetchCandidates, selectUniverse, type Plan, type Selected } from "../backtest/universe.js";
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
  const selected = selectUniverse(candidates, plan);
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
const start = Date.parse(plan.windowStart) / 1000 - plan.warmupDays * 86400;
const end = Date.parse(plan.windowEnd) / 1000 + 86400;
mkdirSync("data/backtest/pools", { recursive: true });
for (const [i, p] of uni.selected.entries()) {
  const path = `data/backtest/pools/${p.address}.json`;
  if (existsSync(path)) {
    log(`[${i + 1}/${uni.selected.length}] ${p.name}: cached`);
    continue;
  }
  try {
    const snap = await fetchPool(g, p.address);
    const { candles, provs } = await fetchCandleRange(g, p.address, "minute", 5, start, end);
    writeFileSync(path, JSON.stringify({ meta: p, snapshot: snap, candles, provenance: provs.map((x) => ({ endpoint: x.endpoint, params: x.params, fetchedAt: x.fetchedAt, sha256: x.sha256 })) }));
    console.log(`[${i + 1}/${uni.selected.length}] ${p.name} (${p.band}): ${candles.length} candles, ${provs.length} calls`);
  } catch (e) {
    console.log(`[${i + 1}/${uni.selected.length}] ${p.name}: FAILED ${(e as Error).message.slice(0, 200)}`);
  }
}
console.log(green(`done · ${g.calls} CoinGecko calls`));
