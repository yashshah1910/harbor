// Constant-product (CPMM) buy model. Exact for PumpSwap and full-range Meteora DAMM v2.
// Units: x = base (token) reserve, y = quote reserve, both in whole units; q in quote units.
// The fee f is charged on the input, so q' = q (1 - f) reaches the curve.

export interface CpmmBuy {
  tokensOut: number;
  /** Average price paid, quote per token, fee included. */
  avgPrice: number;
  /** Mid price before the trade, y / x. */
  mid: number;
  /** avgPrice / mid - 1: the all-in premium including the fee. */
  premiumAllIn: number;
  /** q' / y: the premium the curve alone charges (fee excluded). */
  premiumExFee: number;
  /** Mid price after the trade: mid (1 + q'/y)^2. */
  postMid: number;
}

export function cpmmBuy(q: number, x: number, y: number, feeBps: number): CpmmBuy {
  if (!(x > 0 && y > 0)) throw new Error("cpmmBuy: reserves must be > 0");
  if (!(q >= 0)) throw new Error("cpmmBuy: q must be >= 0");
  const f = feeBps / 1e4;
  const qn = q * (1 - f);
  const tokensOut = (x * qn) / (y + qn);
  const mid = y / x;
  const avgPrice = q > 0 ? q / tokensOut : mid / (1 - f);
  return {
    tokensOut,
    avgPrice,
    mid,
    premiumAllIn: avgPrice / mid - 1,
    premiumExFee: qn / y,
    postMid: mid * (1 + qn / y) ** 2,
  };
}

/**
 * Largest buy q (quote units) whose curve premium stays within impactMaxBps (fee excluded):
 * q'/y <= I  =>  q <= I y / (1 - f).  With several CPMM pools at the same mid, the optimal
 * split q_i ∝ y_i makes them act as one pool with y = Y_eff = Σ y_i.
 */
export function impactCap(yEff: number, impactMaxBps: number, feeBps: number): number {
  if (!(yEff > 0)) return 0;
  return ((impactMaxBps / 1e4) * yEff) / (1 - feeBps / 1e4);
}

/** Modeled all-in premium in bps for a buy of q against effective quote depth yEff. */
export function modeledPremiumBps(q: number, yEff: number, feeBps: number): number {
  // (1 + q'/y) / (1 - f) - 1, exact for a CPMM.
  const f = feeBps / 1e4;
  const qn = q * (1 - f);
  return ((1 + qn / yEff) / (1 - f) - 1) * 1e4;
}

/** Curve impact only (fee excluded), bps. */
export function modeledImpactBps(q: number, yEff: number, feeBps: number): number {
  return ((q * (1 - feeBps / 1e4)) / yEff) * 1e4;
}

/** CPMM liquidity L = sqrt(x y). Unchanged by swaps (up to fee growth); moved only by LP adds/removes. */
export function liquidityL(x: number, y: number): number {
  return Math.sqrt(x * y);
}

/** Reserves implied by L and a mid price P (quote per token): x = L / sqrt(P), y = L sqrt(P). */
export function reservesFromL(L: number, price: number): { x: number; y: number } {
  const s = Math.sqrt(price);
  return { x: L / s, y: L * s };
}
