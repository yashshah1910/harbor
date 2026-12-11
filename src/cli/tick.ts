// One paper decision on live CoinGecko data. Usage:
//   npm run tick                      # the demo mandate (PUMP/USDC on PumpSwap)
//   npm run tick -- --mandate my.json # your own mandate
import { runTick, freshMemory, paperFill, bookFill } from "../desk/tick.js";
import { DeskStore } from "../desk/store.js";
import { arg, bold, dim, gecko, loadMandate, printDecision, usd } from "./common.js";
import { mandateHash } from "../core/mandate.js";

const m = loadMandate();
const g = gecko();
const store = new DeskStore(arg("state", "state/paper")!);
let mem = store.loadMemory() ?? freshMemory(m);
if (mem.mandateHash !== mandateHash(m)) throw new Error("state/ belongs to a different mandate: refusing to run (delete it or pass --state)");

const t = Math.floor(Date.now() / 1000);
console.log(dim(`Harbor · ${m.name} · mandate ${mandateHash(m).slice(0, 8)} · CoinGecko tier: ${g.tier} · decision time ${new Date(t * 1000).toISOString()}`));
const res = await runTick(m, mem, t, {
  gecko: g,
  jupiterKey: process.env.JUPITER_API_KEY || undefined,
  readCap: async (ledger) => ({ exists: true, remainingUsd: Math.max(0, m.hardCapUsd - ledger.spent) }),
  log: (s) => console.error(dim(s)),
});
mem = res.memory;
const r = res.record;
if (r.action === "BUY" && r.decision.sizing && r.market.price) {
  r.fill = paperFill(res.raw, r.decision.sizing.size, m.poolFeeBps, m.slotMinutes, r.quote ? Number(r.quote.outAmount) / 10 ** m.token.decimals : null);
  mem = bookFill(mem, r.fill);
}
printDecision(r.decision);
const mk = r.market;
console.log(
  dim(
    `  market  price $${mk.price?.toPrecision(5)} · 7d VWAP $${mk.vwap7d?.toPrecision(5)} · reserve ${usd(mk.reserveUsd)} · 24h vol ${usd(mk.volume24h)} · ADTV28 ${usd(mk.adtv28)}`,
  ),
);
if (r.quote) console.log(dim(`  quote   ${r.quote.route} → ${r.quote.outAmount} atomic ${m.token.symbol}`));
if (r.fill) console.log(`  ${bold("paper fill")} ${usd(r.fill.spentUsd)} → ${r.fill.tokensOut.toFixed(2)} ${m.token.symbol} @ $${r.fill.fillPrice.toPrecision(5)} (IS ${r.fill.isBps.toFixed(1)} bps)`);
for (const n of r.notes) console.log(dim(`  note    ${n}`));
console.log(dim(`  evidence ${r.evidenceHash} · ${g.calls} CoinGecko calls · Data by CoinGecko API`));
if (!store.hasSlice(r.sliceId)) {
  store.append(r, res.raw);
  store.saveMemory(mem);
} else console.log(dim("  (this slot is already in the ledger; not recorded twice)"));
