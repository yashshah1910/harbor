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
  quoteMints: string[];
  excludedBaseMints: string[];
  bands: { name: string; min: number; max: number | null; count: number; forced?: string[]; dead?: boolean }[];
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

export function selectUniverse(cands: Candidate[], p: Plan): Selected[] {
  const uniq = new Map<string, Candidate>();
  for (const c of cands) if (!uniq.has(c.address)) uniq.set(c.address, c);
  const pool = [...uniq.values()].filter((c) => eligible(c, p));
  const rank = (a: string) => sha256Hex(`${p.seed}:${a}`);
  const taken = new Set<string>();
  const out: Selected[] = [];
  for (const b of p.bands) {
    const inBand = (c: Candidate) => c.reserveUsd >= b.min && (b.max === null || c.reserveUsd < b.max);
    const picks: Selected[] = [];
    for (const f of b.forced ?? []) {
      const c = uniq.get(f);
      if (c && !taken.has(f)) picks.push({ ...c, band: b.name, dead: !!b.dead, rank: rank(f) });
    }
    const rest = pool.filter((c) => inBand(c) && !taken.has(c.address) && !picks.some((x) => x.address === c.address)).sort((x, y) => (rank(x.address) < rank(y.address) ? -1 : 1));
    for (const c of rest) {
      if (picks.length >= b.count) break;
      picks.push({ ...c, band: b.name, dead: !!b.dead, rank: rank(c.address) });
    }
    for (const x of picks) taken.add(x.address);
    out.push(...picks);
  }
  return out;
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
export async function fetchCandidates(c: GeckoClient, p: Plan, log: (s: string) => void): Promise<{ candidates: Candidate[]; provs: Provenance[] }> {
  const out: Candidate[] = [];
  const provs: Provenance[] = [];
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
