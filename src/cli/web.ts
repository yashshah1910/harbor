// The dashboard server. Serves web/ and one JSON endpoint built from the desk's local state.
//   npm run web                 # http://localhost:4173
//   npm run web -- --export     # writes web/data/snapshot.json (a static copy for the README / judges)
import { createServer } from "node:http";
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { demoMandate, mandateHash } from "../core/mandate.js";
import { DeskStore } from "../desk/store.js";
import { arg, flag, loadMandate } from "./common.js";

const port = Number(arg("port", "4173"));
const m = (() => {
  try {
    return loadMandate();
  } catch {
    return demoMandate();
  }
})();

const readJson = (p: string) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null);

function desks() {
  if (!existsSync("state")) return [];
  return readdirSync("state")
    .filter((d) => d.startsWith("desk-") && existsSync(join("state", d, "ledger.jsonl")))
    .map((d) => {
      const dir = join("state", d);
      const store = new DeskStore(dir);
      const records = store.records().slice(-300);
      return { name: d.replace(/^desk-/, ""), treasury: readJson(join(dir, "treasury.json")), memory: store.loadMemory(), roots: readJson(join(dir, "roots.json")) ?? [], records };
    });
}

function watch() {
  const root = join("state", "watch");
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((d) => existsSync(join(root, d, "ledger.jsonl")))
    .map((pool) => {
      const store = new DeskStore(join(root, pool));
      const records = store.records().slice(-96);
      return { pool, mandate: readJson(join(root, pool, "mandate.json")), memory: store.loadMemory(), records };
    });
}

function state() {
  const live = desks();
  const snapshot = readJson("web/data/snapshot.json");
  return {
    generatedAt: new Date().toISOString(),
    mandate: m,
    mandateHash: mandateHash(m),
    desks: live.length ? live : snapshot?.desks ?? [],
    watch: (() => {
      const w = watch();
      return w.length ? w : snapshot?.watch ?? [];
    })(),
    source: live.length ? "live state/" : snapshot ? `snapshot ${snapshot.generatedAt}` : "none",
    controls: readJson("state/controls-devnet.json") ?? readJson("web/data/controls-devnet.json") ?? readJson("state/controls-local.json") ?? readJson("web/data/controls-local.json"),
    controlsLocal: readJson("state/controls-local.json") ?? readJson("web/data/controls-local.json"),
    fork: readJson("state/fork.json") ?? readJson("web/data/fork.json"),
    backtest: readJson("results/results.json") ?? readJson("web/data/backtest.json"),
    calibration: readJson("results/calibration.json"),
  };
}

if (flag("export")) {
  mkdirSync("web/data", { recursive: true });
  const s = state();
  writeFileSync("web/data/snapshot.json", JSON.stringify({ generatedAt: s.generatedAt, desks: s.desks, watch: s.watch }));
  console.log(`wrote web/data/snapshot.json (${s.desks.map((d: any) => `${d.name}: ${d.records.length} decisions`).join(", ")}; watchlist: ${s.watch.length} pools)`);
  process.exit(0);
}

const types: Record<string, string> = { ".md": "text/plain; charset=utf-8", ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png" };
createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/api/state") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(state()));
    return;
  }
  // web/ is the site; prereg/ and results/ are served read-only so the dashboard can link to them.
  const roots: Record<string, string> = { prereg: resolve("prereg"), results: resolve("results") };
  const parts = url.pathname.split("/").filter(Boolean);
  const base = parts[0] && roots[parts[0]] ? roots[parts[0]] : resolve("web");
  const rest = base === resolve("web") ? (parts.length ? parts : ["index.html"]) : parts.slice(1);
  const file = resolve(base, ...rest);
  if (!file.startsWith(base + sep) || !existsSync(file)) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" });
  res.end(readFileSync(file));
}).listen(port, () => console.log(`Harbor dashboard on http://localhost:${port}`));
