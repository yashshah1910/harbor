// Read-only Jupiter quotes, used by rule R4 (is the executable route close to what CoinGecko's
// reserves predict?). Harbor never asks Jupiter for a transaction on mainnet.
import { sha256Hex } from "../core/hash.js";
import type { Provenance } from "./gecko.js";

export interface JupQuote {
  inAmount: bigint;
  outAmount: bigint;
  otherAmountThreshold: bigint;
  route: string;
  priceImpactPct: number;
  prov: Provenance;
}

export async function jupiterQuote(
  inputMint: string,
  outputMint: string,
  amountAtomic: bigint,
  slippageBps: number,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch,
  /** Optional route limits, e.g. { onlyDirectRoutes: "true", dexes: "Pump.fun Amm" } for calibration. */
  extra: Record<string, string> = {},
): Promise<JupQuote | null> {
  const base = apiKey ? "https://api.jup.ag/swap/v1/quote" : "https://lite-api.jup.ag/swap/v1/quote";
  const params: Record<string, string> = { inputMint, outputMint, amount: amountAtomic.toString(), slippageBps: String(slippageBps), ...extra };
  const url = `${base}?${new URLSearchParams(params)}`;
  try {
    const res = await fetchImpl(url, { headers: apiKey ? { "x-api-key": apiKey } : {}, signal: AbortSignal.timeout(15_000) });
    const body = await res.text();
    if (!res.ok) return null;
    const j = JSON.parse(body);
    if (!j.outAmount) return null;
    const labels = (j.routePlan ?? []).map((r: any) => `${r.swapInfo?.label ?? "?"} ${r.percent ?? ""}%`.trim());
    return {
      inAmount: BigInt(j.inAmount),
      outAmount: BigInt(j.outAmount),
      otherAmountThreshold: BigInt(j.otherAmountThreshold),
      route: labels.join(" + "),
      priceImpactPct: Number(j.priceImpactPct ?? 0),
      prov: { source: "Jupiter quote API (read-only)", tier: "keyless", endpoint: "/swap/v1/quote", params, fetchedAt: Math.floor(Date.now() / 1000), sha256: sha256Hex(body) },
    };
  } catch {
    return null;
  }
}
