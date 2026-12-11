// verify --market: is the stored evidence the market as it was, or something the operator wrote?
// Offline verify proves each decision follows from its stored inputs, but an operator could edit those inputs
// (and recompute every hash) to make any decision come out. This re-checks the inputs against two sources the
// operator doesn't control:
//   1. CoinGecko: each decision's settled 1-minute, 15-minute and hourly candles are re-fetched
//      (before_timestamp = the decision's time) and compared both ways over the window both cover: a stored
//      candle must match CoinGecko's field by field, a stored candle CoinGecko doesn't have is invented, and a
//      CoinGecko candle with volume that wasn't stored was dropped. Past candles don't get revised (measured:
//      999/999 one-minute candles equal). The hourly and 15-minute series drive the 7d VWAP (PX), ADTV and the
//      intraday profile; the 1-minute series drives arrival, R0 and R3.
//   2. Solana mainnet: every stored trade's transaction signature must exist on chain, and for a sample the
//      block time must match the trade's time and the trade's wallet must be among the transaction's accounts.
// Not re-checked: trade amounts and sides (R2 weights trades by size), liquidity events (R1, from CoinGecko's
// paid tier) and the pool snapshot (reserves move every block; no archive serves them by time).
import type { Candle } from "../core/stats.js";
import type { DeskStore } from "./store.js";

export type Series = "m1" | "m15" | "h1";

export interface MarketDeps {
  fetchCandles(pool: string, series: Series, before: number): Promise<Candle[]>;
  /** For each signature: true if the chain knows it, false if not. */
  sigsExist(sigs: string[]): Promise<boolean[]>;
  txInfo(sig: string): Promise<{ blockTime: number | null; accounts: string[] } | null>;
  /** How many trades to check in full (time and wallet), spread over the run. */
  timeSample?: number;
}

export interface MarketReport {
  decisions: number;
  candlesCompared: number;
  bySeries: Record<Series, number>;
  trades: number;
  tradesFound: number;
  tradesTimed: number;
  problems: string[];
}

const SETTLED_S = 120; // a candle that closed less than this before decision time may still have been revised
const REL_TOL = 1e-6;
/** Bucket length, and how old the desk lets a stored copy be (it caches the slow series: view.ts). */
const SERIES: Record<Series, { len: number; cache: number; label: string }> = {
  m1: { len: 60, cache: 0, label: "1-minute" },
  m15: { len: 900, cache: 3600, label: "15-minute" },
  h1: { len: 3600, cache: 1800, label: "hourly" },
};

/** Compares one stored series with CoinGecko's over the settled window both cover. */
function compareSeries(stored: Candle[], fresh: Candle[], asOf: number, series: Series): { compared: number; problems: string[] } {
  const { len, cache, label } = SERIES[series];
  if (!stored.length || !fresh.length) return { compared: 0, problems: [] };
  const lo = Math.max(Math.min(...stored.map((c) => c.t)), Math.min(...fresh.map((c) => c.t)));
  const hi = asOf - cache - SETTLED_S - len; // the last bucket start that had closed before the stored copy was taken
  const inWin = (t: number) => t >= lo && t <= hi;
  const S = new Map(stored.filter((c) => inWin(c.t)).map((c) => [c.t, c]));
  const F = new Map(fresh.filter((c) => inWin(c.t)).map((c) => [c.t, c]));
  const hhmm = (t: number) => new Date(t * 1000).toISOString().slice(5, 16).replace("T", " ");
  let edited = 0, invented = 0, dropped = 0, compared = 0;
  let first = "";
  for (const [t, s] of S) {
    const f = F.get(t);
    if (!f) {
      if (s.v > 0) (invented++, (first ||= `${hhmm(t)} stored with volume ${s.v}, CoinGecko has no such candle`));
      continue;
    }
    compared++;
    const off = (["o", "h", "l", "c", "v"] as const).find((k) => Math.abs(f[k] - s[k]) > REL_TOL * Math.max(Math.abs(f[k]), Math.abs(s[k]), 1e-12));
    if (off) (edited++, (first ||= `${hhmm(t)} ${off} stored ${s[off]} vs CoinGecko ${f[off]}`));
  }
  for (const [t, f] of F) if (!S.has(t) && f.v > 0) (dropped++, (first ||= `${hhmm(t)} CoinGecko has volume ${f.v}, not stored`));
  const problems: string[] = [];
  if (edited + invented + dropped)
    problems.push(`${label} candles: ${edited} differ, ${invented} not in CoinGecko, ${dropped} missing from the evidence (first: ${first})`);
  return { compared, problems };
}

export async function checkMarket(store: DeskStore, deps: MarketDeps): Promise<MarketReport> {
  const out: MarketReport = { decisions: 0, candlesCompared: 0, bySeries: { m1: 0, m15: 0, h1: 0 }, trades: 0, tradesFound: 0, tradesTimed: 0, problems: [] };
  const trades = new Map<string, { t: number; wallet: string; sliceId: string }>();
  for (const r of store.records()) {
    const raw = store.raw(r.sliceId) as any;
    if (!raw) {
      out.problems.push(`${r.sliceId}: no evidence file`);
      continue;
    }
    out.decisions++;
    for (const series of ["m1", "m15", "h1"] as const) {
      const stored = (raw[series] ?? []) as Candle[];
      if (!stored.length) continue;
      const c = compareSeries(stored, await deps.fetchCandles(raw.pool.address, series, raw.asOf), raw.asOf, series);
      out.candlesCompared += c.compared;
      out.bySeries[series] += c.compared;
      for (const p of c.problems) out.problems.push(`${r.sliceId}: ${p}`);
    }
    for (const t of raw.trades ?? []) if (!trades.has(t.tx)) trades.set(t.tx, { t: t.t, wallet: t.wallet, sliceId: r.sliceId });
  }

  const sigs = [...trades.keys()];
  out.trades = sigs.length;
  const exists: boolean[] = [];
  for (let i = 0; i < sigs.length; i += 256) exists.push(...(await deps.sigsExist(sigs.slice(i, i + 256))));
  const missing = sigs.filter((_, i) => !exists[i]);
  out.tradesFound = sigs.length - missing.length;
  if (missing.length) out.problems.push(`${missing.length} stored trade(s) have no transaction on Solana mainnet (first: ${missing[0].slice(0, 16)}… in ${trades.get(missing[0])!.sliceId})`);

  const n = Math.min(deps.timeSample ?? 6, sigs.length);
  for (let k = 0; k < n; k++) {
    const sig = sigs[Math.floor((k * sigs.length) / n)];
    const tr = trades.get(sig)!;
    const info = await deps.txInfo(sig);
    if (!info) continue; // pruned from this RPC's history; existence was checked above
    out.tradesTimed++;
    if (info.blockTime == null || Math.abs(info.blockTime - tr.t) > 60)
      out.problems.push(`trade ${sig.slice(0, 16)}… (${tr.sliceId}): stored at ${tr.t}, landed at ${info.blockTime}`);
    if (!info.accounts.includes(tr.wallet)) out.problems.push(`trade ${sig.slice(0, 16)}… (${tr.sliceId}): stored wallet ${tr.wallet.slice(0, 8)}… is not in the transaction`);
  }
  return out;
}
