// Typed fetchers over the CoinGecko onchain API. Parsers are exported separately so tests can
// run them on saved fixtures without the network.
import type { Candle, Trade } from "../core/stats.js";
import type { SafetyView } from "../core/guards.js";
import type { Fetched, GeckoClient, Provenance } from "./gecko.js";

export interface PoolSnapshot {
  address: string;
  name: string;
  dex: string;
  baseMint: string;
  quoteMint: string;
  baseSymbol: string;
  quoteSymbol: string;
  /** Base (token) reserve, whole tokens. */
  x: number;
  /** Quote reserve, whole quote tokens. */
  y: number;
  basePriceUsd: number;
  quotePriceUsd: number;
  reserveUsd: number;
  volumeUsd: { m5: number; m15: number; m30: number; h1: number; h6: number; h24: number };
  tx: { h1: { buys: number; sells: number; uniqueTraders: number | null }; h24: { buys: number; sells: number; uniqueTraders: number | null } };
  createdAt: number | null;
  prov: Provenance;
}

const num = (x: unknown): number => (x === null || x === undefined || x === "" ? NaN : Number(x));
const stripNet = (id: string | undefined): string => (id ?? "").replace(/^solana_/, "");

export function parsePool(f: Fetched<any>): PoolSnapshot {
  const d = f.data.data;
  const a = d.attributes;
  const rel = d.relationships ?? {};
  const inc: any[] = f.data.included ?? [];
  const tok = (id: string) => inc.find((x) => x.id === id)?.attributes ?? {};
  const baseId = rel.base_token?.data?.id;
  const quoteId = rel.quote_token?.data?.id;
  const [baseName, quoteName] = String(a.name ?? "").split(" / ");
  const t = (w: string) => ({
    buys: num(a.transactions?.[w]?.buys) || 0,
    sells: num(a.transactions?.[w]?.sells) || 0,
    uniqueTraders: a.transactions?.[w]?.unique_traders === undefined ? null : num(a.transactions[w].unique_traders),
  });
  const v = (w: string) => num(a.volume_usd?.[w]) || 0;
  return {
    address: a.address,
    name: a.name,
    dex: stripNet(rel.dex?.data?.id) || "unknown",
    baseMint: stripNet(baseId),
    quoteMint: stripNet(quoteId),
    baseSymbol: tok(baseId).symbol ?? baseName ?? "",
    quoteSymbol: tok(quoteId).symbol ?? quoteName ?? "",
    x: num(a.base_token_balance),
    y: num(a.quote_token_balance),
    basePriceUsd: num(a.base_token_price_usd),
    quotePriceUsd: num(a.quote_token_price_usd),
    reserveUsd: num(a.reserve_in_usd),
    volumeUsd: { m5: v("m5"), m15: v("m15"), m30: v("m30"), h1: v("h1"), h6: v("h6"), h24: v("h24") },
    tx: { h1: t("h1"), h24: t("h24") },
    createdAt: a.pool_created_at ? Math.floor(Date.parse(a.pool_created_at) / 1000) : null,
    prov: f.prov,
  };
}

/** ohlcv_list rows are [t, o, h, l, c, volume_usd], newest first. Returned oldest first. */
export function parseOhlcv(f: Fetched<any>): Candle[] {
  const rows: number[][] = f.data?.data?.attributes?.ohlcv_list ?? [];
  return rows
    .map((r) => ({ t: Number(r[0]), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]), v: Number(r[5]) }))
    .sort((a, b) => a.t - b.t);
}

export function parseTrades(f: Fetched<any>, tokenMint: string): Trade[] {
  const rows: any[] = f.data?.data ?? [];
  return rows
    .map((r) => {
      const a = r.attributes;
      const buy = a.kind === "buy";
      const price = buy ? num(a.price_to_in_usd) : num(a.price_from_in_usd);
      return {
        t: Math.floor(Date.parse(a.block_timestamp) / 1000),
        wallet: a.tx_from_address,
        kind: buy ? ("buy" as const) : ("sell" as const),
        usd: num(a.volume_in_usd),
        price,
        tx: a.tx_hash,
        anomalous: a.is_anomalous === true,
        // Sanity: the token side must be the mandate's token.
        _tokenOk: (buy ? a.to_token_address : a.from_token_address) === tokenMint,
      };
    })
    .filter((x) => x._tokenOk && Number.isFinite(x.usd))
    .map(({ _tokenOk, ...t }) => t)
    .sort((a, b) => a.t - b.t);
}

export function parseTokenInfo(f: Fetched<any>): SafetyView & { gtScore: number | null; holders: number | null } {
  const a = f.data?.data?.attributes ?? {};
  return {
    mintAuthority: a.mint_authority ?? null,
    freezeAuthority: a.freeze_authority ?? null,
    isHoneypot: a.is_honeypot ?? null,
    gtScore: a.gt_score === undefined ? null : num(a.gt_score),
    holders: a.holders?.count === undefined ? null : num(a.holders.count),
  };
}

export interface LiquidityEvent {
  t: number;
  kind: "add" | "remove";
  base: number;
  quote: number;
  tx: string;
}

/** liquidity_events (Analyst+): Solana PumpSwap and Meteora DAMM v2, from May 2026. */
export function parseLiquidityEvents(f: Fetched<any>): LiquidityEvent[] {
  const rows: any[] = f.data?.data ?? [];
  return rows
    .map((r) => {
      const a = r.attributes ?? r;
      // The API reports kind "add" or "remove". Anything else fails the whole read, so R1 falls back to
      // reserve snapshots (or can't check) rather than counting an unknown event as liquidity added.
      const k = String(a.kind ?? a.event_type ?? "").toLowerCase();
      if (k !== "add" && k !== "remove") throw new Error(`unknown liquidity event kind "${k}"`);
      const kind = k as "add" | "remove";
      return {
        t: Math.floor(Date.parse(a.block_timestamp ?? a.timestamp) / 1000),
        kind,
        base: Math.abs(num(a.base_token_amount ?? a.base_amount)),
        quote: Math.abs(num(a.quote_token_amount ?? a.quote_amount)),
        tx: a.tx_hash ?? "",
      };
    })
    .filter((e) => Number.isFinite(e.t) && Number.isFinite(e.base) && Number.isFinite(e.quote));
}

// ---- fetchers ----

export async function fetchPool(c: GeckoClient, pool: string): Promise<PoolSnapshot> {
  return parsePool(await c.get(`/networks/solana/pools/${pool}`, { include: "base_token,quote_token,dex", include_composition: "true" }));
}

export async function fetchTokenPools(c: GeckoClient, mint: string): Promise<PoolSnapshot[]> {
  const f = await c.get(`/networks/solana/tokens/${mint}/pools`, { include: "base_token,quote_token,dex", sort: "h24_volume_usd_liquidity_desc" });
  return (f.data.data ?? []).map((d: any) => parsePool({ data: { data: d, included: f.data.included }, prov: f.prov }));
}

export async function fetchCandles(
  c: GeckoClient,
  pool: string,
  timeframe: "minute" | "hour" | "day",
  aggregate: number,
  opts: { before?: number; limit?: number } = {},
): Promise<{ candles: Candle[]; prov: Provenance }> {
  const f = await c.get(`/networks/solana/pools/${pool}/ohlcv/${timeframe}`, {
    aggregate,
    limit: opts.limit ?? 1000,
    currency: "usd",
    before_timestamp: opts.before,
    include_empty_intervals: "true",
  });
  return { candles: parseOhlcv(f), prov: f.prov };
}

/** Pages backwards from `to` until `from` is covered (or history ends). */
export async function fetchCandleRange(
  c: GeckoClient,
  pool: string,
  timeframe: "minute" | "hour" | "day",
  aggregate: number,
  from: number,
  to: number,
): Promise<{ candles: Candle[]; provs: Provenance[] }> {
  const seen = new Map<number, Candle>();
  const provs: Provenance[] = [];
  let before = to;
  for (let i = 0; i < 400; i++) {
    const { candles, prov } = await fetchCandles(c, pool, timeframe, aggregate, { before });
    provs.push(prov);
    if (!candles.length) break;
    for (const x of candles) if (x.t >= from && x.t < to) seen.set(x.t, x);
    const oldest = candles[0].t;
    if (oldest <= from || oldest >= before) break;
    before = oldest;
  }
  return { candles: [...seen.values()].sort((a, b) => a.t - b.t), provs };
}

export async function fetchTrades(c: GeckoClient, pool: string, tokenMint: string): Promise<{ trades: Trade[]; prov: Provenance }> {
  const f = await c.get(`/networks/solana/pools/${pool}/trades`, {});
  return { trades: parseTrades(f, tokenMint), prov: f.prov };
}

export async function fetchTokenInfo(c: GeckoClient, mint: string) {
  const f = await c.get(`/networks/solana/tokens/${mint}/info`, {});
  return { info: parseTokenInfo(f), prov: f.prov };
}

/** Pages liquidity_events newest-first until older than `since`. Analyst+ only. */
export async function fetchLiquidityEvents(c: GeckoClient, pool: string, since: number): Promise<{ events: LiquidityEvent[]; provs: Provenance[] }> {
  const events: LiquidityEvent[] = [];
  const provs: Provenance[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 200; i++) {
    const f = await c.get(`/networks/solana/pools/${pool}/liquidity_events`, { per_page: 50, cursor });
    provs.push(f.prov);
    const batch = parseLiquidityEvents(f);
    events.push(...batch);
    cursor = f.data?.meta?.next_cursor ?? f.data?.links?.next_cursor ?? undefined;
    if (!cursor || !batch.length || Math.min(...batch.map((e) => e.t)) < since) break;
  }
  return { events: events.filter((e) => e.t >= since).sort((a, b) => a.t - b.t), provs };
}
