// The shadow watchlist: the same decide() as the desk, in paper mode, across several pools at once.
// Nothing is bought. Every decision, refusals included, is stored with its raw CoinGecko inputs,
// so the refusals it records were on record before anyone knew whether they were right.
//   npm run watch                          # PUMP/USDC plus the live pools of prereg/universe.json (up to 6)
//   npm run watch -- --pools <a,b,c>       # your own pool addresses
//   npm run watch -- --rounds 1            # one pass and exit
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { demoMandate, mandateHash, type Mandate } from "../core/mandate.js";
import { freshMemory, paperFill, bookFill, runTick } from "../desk/tick.js";
import { DeskStore } from "../desk/store.js";
import { sleep } from "../data/gecko.js";
import { arg, bold, dim, gecko, printDecision, usd } from "./common.js";

const g = gecko();
const rounds = Number(arg("rounds", "0")); // 0 = forever
const interval = Number(arg("interval", "900"));
const max = Number(arg("max", "6"));
const EXCLUDED = new Set(["So11111111111111111111111111111111111111112", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]);

function defaultPools(): string[] {
  const out = [demoMandate().pool];
  if (existsSync("prereg/universe.json")) {
    const u = JSON.parse(readFileSync("prereg/universe.json", "utf8"));
    for (const p of u.selected ?? []) if (!p.dead && !out.includes(p.address)) out.push(p.address);
  }
  return out.slice(0, max);
}
const pools = (arg("pools")?.split(",").map((s) => s.trim()).filter(Boolean) ?? defaultPools()).slice(0, Math.max(max, 1));

/** A shadow mandate for one pool: the demo mandate's rules and budget, pointed at that pool's base token. */
async function mandateFor(pool: string): Promise<Mandate | null> {
  const f = await g.get(`/networks/solana/pools/${pool}`, { include: "base_token,dex" });
  const d = f.data.data;
  const base = (f.data.included ?? []).find((x: any) => x.type === "token" && x.id === d.relationships?.base_token?.data?.id)?.attributes;
  const dex = String(d.relationships?.dex?.data?.id ?? "");
  if (!base?.address || EXCLUDED.has(base.address) || base.decimals == null) return null;
  return demoMandate({
    name: `watch-${String(base.symbol).toLowerCase()}`,
    token: { mint: base.address, symbol: String(base.symbol), decimals: Number(base.decimals) },
    pool,
    // The pool's own fee when CoinGecko reports it (DAMM v2 fees vary by pool); 30 bps otherwise.
    poolFeeBps: Number.isFinite(Number(d.attributes?.pool_fee_percentage)) && d.attributes?.pool_fee_percentage !== null ? Math.round(Number(d.attributes.pool_fee_percentage) * 100) : dex.includes("damm") ? 25 : 30,
  });
}

const desks: { m: Mandate; store: DeskStore }[] = [];
for (const pool of pools) {
  try {
    const m = await mandateFor(pool);
    if (!m) {
      console.log(dim(`skip ${pool}: base token is SOL/USDC/USDT or has no decimals`));
      continue;
    }
    const dir = `state/watch/${pool}`;
    desks.push({ m, store: new DeskStore(dir) });
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/mandate.json`, JSON.stringify(m, null, 1));
    console.log(dim(`watching ${m.token.symbol} · pool ${pool} · mandate ${mandateHash(m).slice(0, 8)}`));
  } catch (e) {
    console.log(dim(`skip ${pool}: ${(e as Error).message.slice(0, 120)}`));
  }
}
if (!desks.length) throw new Error("no pools to watch");

for (let round = 1; rounds === 0 || round <= rounds; round++) {
  const t0 = Date.now();
  for (const { m, store } of desks) {
    let mem = store.loadMemory() ?? freshMemory(m);
    if (mem.mandateHash !== mandateHash(m)) mem = freshMemory(m);
    const t = Math.floor(Date.now() / 1000);
    try {
      const res = await runTick(m, mem, t, {
        gecko: g,
        jupiterKey: process.env.JUPITER_API_KEY || undefined,
        readCap: async (ledger) => ({ exists: true, remainingUsd: Math.max(0, m.hardCapUsd - ledger.spent) }),
      });
      mem = res.memory;
      const r = res.record;
      if (r.action === "BUY" && r.decision.sizing && r.market.price) {
        r.fill = paperFill(res.raw, r.decision.sizing.size, m.poolFeeBps, m.slotMinutes, r.quote ? Number(r.quote.outAmount) / 10 ** m.token.decimals : null);
        mem = bookFill(mem, r.fill);
      }
      if (!store.hasSlice(r.sliceId)) {
        store.append(r, res.raw);
        store.saveMemory(mem);
      }
      console.log(`${bold(m.token.symbol.padEnd(10))} ${r.action.padEnd(5)} ${r.reason}${r.fill ? ` · paper ${usd(r.fill.spentUsd)}` : ""}`);
      if (process.argv.includes("--verbose")) printDecision(r.decision);
    } catch (e) {
      console.log(`${bold(m.token.symbol.padEnd(10))} ${dim(`tick failed (nothing recorded): ${(e as Error).message.slice(0, 160)}`)}`);
    }
  }
  if (rounds !== 0 && round >= rounds) break;
  await sleep(Math.max(0, interval * 1000 - (Date.now() - t0)));
}
console.log(dim(`${g.calls} CoinGecko calls · Data by CoinGecko API`));
