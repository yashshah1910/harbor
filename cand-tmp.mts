import { GeckoClient } from "./src/data/gecko.ts";
const c = new GeckoClient({});
const out: any[] = [];
for (const dex of ["pumpswap", "meteora-damm-v2"]) for (const sort of ["h24_volume_usd_desc", "h24_tx_count_desc"]) for (let page = 1; page <= 10; page++) {
  try {
    const f = await c.get(`/networks/solana/dexes/${dex}/pools`, { sort, page });
    for (const d of f.data.data ?? []) out.push({ dex, addr: d.attributes.address, name: d.attributes.name, created: d.attributes.pool_created_at, reserve: Number(d.attributes.reserve_in_usd), vol: Number(d.attributes.volume_usd.h24) });
  } catch (e) { console.log(dex, sort, page, (e as Error).message.slice(0, 120)); break; }
}
const uniq = new Map(out.map((x) => [x.addr, x]));
const old = [...uniq.values()].filter((x) => x.created && x.created < "2026-10-01");
console.log("unique", uniq.size, "created<Oct1", old.length);
const band = (r: number) => r < 5e4 ? "<50k" : r < 2.5e5 ? "50-250k" : r < 1e6 ? "250k-1M" : r < 5e6 ? "1-5M" : "5M+";
const counts: any = {};
for (const x of old) { const k = x.dex + " " + band(x.reserve); counts[k] = (counts[k] ?? 0) + 1; }
console.log(counts);
console.log(old.slice(0, 50).map((x) => `${x.dex} ${x.name} ${x.created.slice(0,10)} ${Math.round(x.reserve)}`).join("\n"));
