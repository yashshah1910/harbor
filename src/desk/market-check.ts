// verify --market: is the stored evidence the market as it was, or something the operator wrote?
// Offline verify proves each decision follows from its stored inputs, but an operator could edit those inputs
// (and recompute every hash) to make any decision come out. This re-checks the inputs against two sources the
// operator doesn't control:
//   1. CoinGecko: each decision's settled 1-minute candles are re-fetched (before_timestamp = the decision's
//      time) and must match what was stored. Past minute candles don't get revised (measured: 999/999 equal).
//   2. Solana mainnet: every stored trade's transaction signature must exist on chain, and for a sample the
//      block time must match the trade's time and the trade's wallet must be among the transaction's accounts.
import type { Candle } from "../core/stats.js";
import type { DeskStore } from "./store.js";

export interface MarketDeps {
  fetchM1(pool: string, before: number): Promise<Candle[]>;
  /** For each signature: true if the chain knows it, false if not. */
  sigsExist(sigs: string[]): Promise<boolean[]>;
  txInfo(sig: string): Promise<{ blockTime: number | null; accounts: string[] } | null>;
  /** How many trades to check in full (time and wallet), spread over the run. */
  timeSample?: number;
}

export interface MarketReport {
  decisions: number;
  candlesCompared: number;
  trades: number;
  tradesFound: number;
  tradesTimed: number;
  problems: string[];
}

const SETTLED_S = 120; // a candle younger than this at decision time may still have been forming
const REL_TOL = 1e-6;

export async function checkMarket(store: DeskStore, deps: MarketDeps): Promise<MarketReport> {
  const out: MarketReport = { decisions: 0, candlesCompared: 0, trades: 0, tradesFound: 0, tradesTimed: 0, problems: [] };
  const trades = new Map<string, { t: number; wallet: string; sliceId: string }>();
  for (const r of store.records()) {
    const raw = store.raw(r.sliceId) as any;
    if (!raw) {
      out.problems.push(`${r.sliceId}: no evidence file`);
      continue;
    }
    out.decisions++;
    const fresh = new Map((await deps.fetchM1(raw.pool.address, raw.asOf)).map((c) => [c.t, c]));
    let bad = 0;
    let firstBad = "";
    for (const s of raw.m1 as Candle[]) {
      if (s.t > raw.asOf - SETTLED_S) continue;
      const f = fresh.get(s.t);
      if (!f) continue; // the window edge; a candle CoinGecko no longer returns proves nothing either way
      out.candlesCompared++;
      const off = (["o", "h", "l", "c", "v"] as const).find((k) => Math.abs(f[k] - s[k]) > REL_TOL * Math.max(Math.abs(f[k]), Math.abs(s[k]), 1e-12));
      if (off) {
        bad++;
        firstBad ||= `${new Date(s.t * 1000).toISOString().slice(11, 16)} ${off} stored ${s[off]} vs CoinGecko ${f[off]}`;
      }
    }
    if (bad) out.problems.push(`${r.sliceId}: ${bad} stored 1-minute candle(s) differ from CoinGecko (first: ${firstBad})`);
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
