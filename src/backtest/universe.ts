// Pre-registered universe selection (see prereg/PREREGISTRATION.md). Deterministic given the
// candidate listing and the seed: bands by today's reserve, filled in sha256(seed:address) order.
import { sha256Hex } from "../core/hash.js";
import type { GeckoClient, Provenance } from "../data/gecko.js";

export interface Plan {
  seed: string;
  createdBefore: string;
  dexes: string[];
  listingSorts: string[];
  listingPages: number;
  /** Amendment 2: established tokens' pools, found through the network-wide listing and /tokens/{mint}/pools. */
  tokenPools?: { networkListingSorts: string[]; networkListingPages: number; maxTokens: number };
  quoteMints: string[];
  excludedBaseMints: string[];
  bands: { name: string; min: number; max: number | null; count: number; forced?: string[]; dead?: boolean }[];
  /** Amendment 4: live established pools from megafilter, and a draw that skips pools not trading at the window start. */
  amendment4?: { liveMegafilterPages: number; minActiveWarmupDays: number; maxDrawsPerBand: number };
}

export interface Candidate {
  address: string;
  name: string;
  dex: string;
  baseMint: string;
  quoteMint: string;
  createdAt: string | null;
  reserveUsd: number;
  volume24h: number;
  source: string;
}

export interface Selected extends Candidate {
  band: string;
  dead: boolean;
  rank: string;
}

export function eligible(c: Candidate, p: Plan): boolean {
  if (!c.createdAt || c.createdAt >= p.createdBefore) return false;
  if (!p.quoteMints.includes(c.quoteMint)) return false;
  if (p.excludedBaseMints.includes(c.baseMint)) return false;
  return p.dexes.includes(c.dex);
}

/** Each band's draw order: forced pools first, then eligible pools in sha256(seed:address) order. */
export function bandOrders(cands: Candidate[], p: Plan): { band: Plan["bands"][number]; order: Selected[] }[] {
  const uniq = new Map<string, Candidate>();
  for (const c of cands) if (!uniq.has(c.address)) uniq.set(c.address, c);
  const pool = [...uniq.values()].filter((c) => eligible(c, p));
  const rank = (a: string) => sha256Hex(`${p.seed}:${a}`);
  const forcedAll = new Set(p.bands.flatMap((b) => b.forced ?? []));
  return p.bands.map((b) => {
    const inBand = (c: Candidate) => c.reserveUsd >= b.min && (b.max === null || c.reserveUsd < b.max);
    const order: Selected[] = [];
    for (const f of b.forced ?? []) {
      const c = uniq.get(f);
      if (c) order.push({ ...c, band: b.name, dead: !!b.dead, rank: rank(f) });
    }
    const rest = pool.filter((c) => inBand(c) && !forcedAll.has(c.address)).sort((x, y) => (rank(x.address) < rank(y.address) ? -1 : 1));
    for (const c of rest) order.push({ ...c, band: b.name, dead: !!b.dead, rank: rank(c.address) });
    return { band: b, order };
  });
}

/** The original rule: the first `count` of each band's order. */
export function selectUniverse(cands: Candidate[], p: Plan): Selected[] {
  return bandOrders(cands, p).flatMap(({ band, order }) => order.slice(0, band.count));
}

/** Amendment 4: days in the 28-day warm-up with any volume. A pool must trade on at least `minActiveWarmupDays` to be drawn. */
export function activeWarmupDays(candles: { t: number; v: number }[], windowStart: number, warmupDays: number): number {
  const days = new Set<number>();
  for (const c of candles) if (c.t >= windowStart - warmupDays * 86400 && c.t < windowStart && c.v > 0) days.add(Math.floor(c.t / 86400));
  return days.size;
}

const strip = (id: string | undefined) => (id ?? "").replace(/^solana_/, "");

export function candidateFromApi(d: any, source: string): Candidate {
  const a = d.attributes;
  return {
    address: a.address,
    name: a.name,
    dex: strip(d.relationships?.dex?.data?.id),
    baseMint: strip(d.relationships?.base_token?.data?.id),
    quoteMint: strip(d.relationships?.quote_token?.data?.id),
    createdAt: a.pool_created_at ?? null,
    reserveUsd: Number(a.reserve_in_usd ?? 0),
    volume24h: Number(a.volume_usd?.h24 ?? 0),
    source,
  };
}

/** Fetches the keyless candidate listings, plus megafilter dead pools when an Analyst key is set. */
export async function fetchCandidates(
  c: GeckoClient,
  p: Plan,
  log: (s: string) => void,
  prior?: { candidates: Candidate[]; provs: Provenance[] },
): Promise<{ candidates: Candidate[]; provs: Provenance[] }> {
  const out: Candidate[] = [];
  const provs: Provenance[] = [];
  if (prior) {
    // The dex listings fetched for the first selection (amendment 2 keeps them as they were).
    out.push(...prior.candidates.filter((x) => !x.source.startsWith("network/") && !x.source.startsWith("token/")));
    provs.push(...prior.provs.filter((x) => x.endpoint.includes("/dexes/")));
    log(`reusing ${out.length} dex-listing rows from the first selection`);
  } else
    for (const dex of p.dexes)
      for (const sort of p.listingSorts)
        for (let page = 1; page <= p.listingPages; page++) {
          const f = await c.get(`/networks/solana/dexes/${dex}/pools`, { sort, page });
          provs.push(f.prov);
          const rows = f.data.data ?? [];
          for (const d of rows) out.push(candidateFromApi(d, `${dex}/${sort}/p${page}`));
          log(`listing ${dex} ${sort} page ${page}: ${rows.length}`);
          if (!rows.length) break;
        }
  // The base listing has no relationships for dex on some rows; fill from the path.
  for (const x of out) if (!x.dex) x.dex = x.source.split("/")[0];

  if (p.tokenPools) {
    // Amendment 2: today's busiest pools are days old, so the dex listings alone hold almost no pool
    // with a warm-up. Take base tokens from the network-wide listing (any dex), then list each token's
    // pools; its PumpSwap / DAMM v2 pools enter as candidates under the same eligibility rule.
    const mints = new Set<string>();
    for (const sort of p.tokenPools.networkListingSorts)
      for (let page = 1; page <= p.tokenPools.networkListingPages; page++) {
        const f = await c.get(`/networks/solana/pools`, { sort, page, include: "base_token,quote_token,dex" });
        provs.push(f.prov);
        const rows = f.data.data ?? [];
        for (const d of rows) {
          const cand = candidateFromApi(d, `network/${sort}/p${page}`);
          out.push(cand);
          if (cand.baseMint && !p.excludedBaseMints.includes(cand.baseMint)) mints.add(cand.baseMint);
        }
        log(`network listing ${sort} page ${page}: ${rows.length}`);
        if (!rows.length) break;
      }
    const order = [...mints].sort((a, b) => (sha256Hex(`${p.seed}:${a}`) < sha256Hex(`${p.seed}:${b}`) ? -1 : 1)).slice(0, p.tokenPools.maxTokens);
    for (const [i, mint] of order.entries()) {
      try {
        const f = await c.get(`/networks/solana/tokens/${mint}/pools`, { include: "base_token,quote_token,dex" });
        provs.push(f.prov);
        const rows = f.data.data ?? [];
        let kept = 0;
        for (const d of rows) {
          const cand = candidateFromApi(d, `token/${mint}`);
          if (p.dexes.includes(cand.dex)) {
            out.push(cand);
            kept++;
          }
        }
        log(`token ${i + 1}/${order.length} ${mint.slice(0, 6)}…: ${rows.length} pools, ${kept} on ${p.dexes.join("/")}`);
      } catch (e) {
        log(`token ${mint}: ${(e as Error).message.slice(0, 120)}`);
      }
    }
  }

  if (c.hasAnalyst && p.amendment4) {
    // Amendment 4: established pools that are still live, so the $50k-$5M bands are not empty.
    const hours = Math.floor((Date.now() - Date.parse(p.createdBefore)) / 3.6e6);
    for (const dex of p.dexes)
      for (let page = 1; page <= p.amendment4.liveMegafilterPages; page++) {
        const f = await c.get(`/pools/megafilter`, {
          networks: "solana",
          dexes: dex,
          reserve_in_usd_min: 50000,
          pool_created_hour_min: hours,
          sort: "h24_volume_usd_desc",
          include: "base_token,quote_token,dex",
          page,
        });
        provs.push(f.prov);
        const rows = f.data.data ?? [];
        for (const d of rows) out.push(candidateFromApi(d, `megafilter-live/${dex}/p${page}`));
        log(`megafilter live ${dex} page ${page}: ${rows.length}`);
        if (!rows.length) break;
      }
  }
  if (c.hasAnalyst) {
    const hours = Math.floor((Date.now() - Date.parse(p.createdBefore)) / 3.6e6);
    for (const dex of p.dexes)
      for (let page = 1; page <= 5; page++) {
        const f = await c.get(`/pools/megafilter`, {
          networks: "solana",
          dexes: dex,
          reserve_in_usd_max: 50000,
          pool_created_hour_min: hours,
          sort: "h24_volume_usd_asc",
          include: "base_token,quote_token,dex",
          page,
        });
        provs.push(f.prov);
        const rows = f.data.data ?? [];
        for (const d of rows) out.push(candidateFromApi(d, `megafilter/${dex}/p${page}`));
        if (!rows.length) break;
      }
  }
  return { candidates: out, provs };
}
