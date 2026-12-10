// CoinGecko onchain (GeckoTerminal) gateway. One client for three tiers:
//   - Pro/Analyst key: https://pro-api.coingecko.com/api/v3/onchain  (x-cg-pro-api-key, 500 calls/min)
//   - Demo key:        https://api.coingecko.com/api/v3/onchain      (x-cg-demo-api-key, 30 calls/min)
//   - Keyless:         https://api.geckoterminal.com/api/v2           (public, 30 calls/min, 180 days of history)
// Paths below the base are the same on all three. Every response is wrapped with its provenance
// (endpoint, params, fetch time, sha256 of the body) so any number in the ledger can be traced.
import { sha256Hex } from "../core/hash.js";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";

export type Tier = "pro" | "demo" | "keyless";

export interface Provenance {
  source: string;
  tier: Tier;
  endpoint: string;
  params: Record<string, string>;
  fetchedAt: number;
  sha256: string;
}

export interface Fetched<T> {
  data: T;
  prov: Provenance;
}

export interface GeckoOptions {
  proKey?: string;
  demoKey?: string;
  /** Directory for a response cache (backtest fetches). Off by default. */
  cacheDir?: string;
  /** Override the clock (tests). */
  now?: () => number;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
}

export class GeckoClient {
  readonly tier: Tier;
  readonly base: string;
  private headers: Record<string, string>;
  private minGapMs: number;
  private baseGapMs = 0;
  private nextAt = 0;
  private opts: GeckoOptions;
  calls = 0;

  constructor(opts: GeckoOptions = {}) {
    this.opts = opts;
    if (opts.proKey) {
      this.tier = "pro";
      this.base = "https://pro-api.coingecko.com/api/v3/onchain";
      this.headers = { "x-cg-pro-api-key": opts.proKey };
      this.minGapMs = 130; // ~460/min, under the 500/min Analyst limit
    } else if (opts.demoKey) {
      this.tier = "demo";
      this.base = "https://api.coingecko.com/api/v3/onchain";
      this.headers = { "x-cg-demo-api-key": opts.demoKey };
      this.minGapMs = 2100;
    } else {
      this.tier = "keyless";
      this.base = "https://api.geckoterminal.com/api/v2";
      this.headers = {};
      this.minGapMs = 2500; // 30 calls/min public limit (shared per IP), with margin
    }
    this.headers.accept = "application/json";
    this.baseGapMs = this.minGapMs;
  }

  /** The current spacing between calls (ms). It widens after a 429 and relaxes back after successes. */
  get gapMs(): number {
    return this.minGapMs;
  }

  /**
   * Keys, in order: COINGECKO_PRO_API_KEY (Pro/Analyst), COINGECKO_DEMO_API_KEY, or a generic
   * COINGECKO_API_KEY whose tier COINGECKO_BASE_URL decides (pro-api.coingecko.com → Pro, api.coingecko.com → Demo;
   * Pro when no base URL is given). No key: the keyless GeckoTerminal API.
   */
  static fromEnv(env: NodeJS.ProcessEnv = process.env, extra: Partial<GeckoOptions> = {}): GeckoClient {
    let proKey = env.COINGECKO_PRO_API_KEY || undefined;
    let demoKey = env.COINGECKO_DEMO_API_KEY || undefined;
    const generic = env.COINGECKO_API_KEY || undefined;
    if (generic && !proKey && !demoKey) {
      const base = (env.COINGECKO_BASE_URL ?? "").toLowerCase();
      if (base.includes("pro-api.")) proKey = generic;
      else if (base.includes("api.coingecko.com")) demoKey = generic;
      else proKey = generic;
    }
    return new GeckoClient({ proKey, demoKey, ...extra });
  }

  get hasAnalyst(): boolean {
    return this.tier === "pro";
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /** GET a path under the onchain base, with rate limiting, 429/5xx backoff and optional disk cache. */
  async get<T = any>(path: string, params: Record<string, string | number | boolean | undefined> = {}): Promise<Fetched<T>> {
    const p: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) if (v !== undefined) p[k] = String(v);
    const qs = new URLSearchParams(p).toString();
    const url = `${this.base}${path}${qs ? `?${qs}` : ""}`;
    const cacheFile = this.opts.cacheDir ? join(this.opts.cacheDir, sha256Hex(`${path}?${qs}`).slice(0, 40) + ".json") : null;
    if (cacheFile && existsSync(cacheFile)) {
      const c = JSON.parse(readFileSync(cacheFile, "utf8"));
      return c as Fetched<T>;
    }
    const f = this.opts.fetchImpl ?? fetch;
    let delay = 4000;
    for (let attempt = 0; ; attempt++) {
      const wait = this.nextAt - Date.now();
      if (wait > 0) await sleep(wait);
      this.nextAt = Date.now() + this.minGapMs;
      this.calls++;
      let res: Response;
      try {
        res = await f(url, { headers: this.headers, signal: AbortSignal.timeout(30_000) });
      } catch (e) {
        if (attempt >= 4) throw new Error(`GET ${path} failed: ${(e as Error).message}`);
        await sleep(delay);
        delay *= 2;
        continue;
      }
      const body = await res.text();
      if (res.status === 429 || res.status >= 500) {
        if (attempt >= 7) throw new Error(`GET ${path}: HTTP ${res.status} after ${attempt + 1} tries`);
        // A 429 means the shared limit is tighter than our spacing: widen the spacing for every later
        // call (up to 20 s) instead of only backing off this one, so the client settles at a rate that works.
        if (res.status === 429) this.minGapMs = Math.min(Math.round(this.minGapMs * 1.5), Math.max(20_000, this.baseGapMs));
        const retryAfter = Number(res.headers.get("retry-after"));
        const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : delay;
        this.opts.log?.(`HTTP ${res.status} on ${path}; retrying in ${Math.round(wait / 1000)}s (spacing now ${(this.minGapMs / 1000).toFixed(1)}s)`);
        await sleep(wait);
        delay = Math.min(delay * 2, 30_000);
        continue;
      }
      this.minGapMs = Math.max(this.baseGapMs, Math.round(this.minGapMs * 0.97));
      if (!res.ok) throw new HttpError(res.status, `GET ${path}: HTTP ${res.status} ${body.slice(0, 300)}`);
      const out: Fetched<T> = {
        data: JSON.parse(body) as T,
        prov: { source: "CoinGecko onchain API (GeckoTerminal)", tier: this.tier, endpoint: path, params: p, fetchedAt: Math.floor(this.now() / 1000), sha256: sha256Hex(body) },
      };
      if (cacheFile) {
        mkdirSync(dirname(cacheFile), { recursive: true });
        writeFileSync(cacheFile, JSON.stringify(out));
      }
      return out;
    }
  }
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    msg: string,
  ) {
    super(msg);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
