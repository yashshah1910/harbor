// Says what this machine can run, without printing any secret:
//   npm run doctor
// - which CoinGecko tier the keys in .env give (keyless GeckoTerminal, Demo, or Pro/Analyst)
// - whether liquidity_events (Analyst) answers, so R1 can read LP adds/removes directly
// - the devnet payer's address and balance, if one has been generated
import { existsSync } from "node:fs";
import { Connection } from "@solana/web3.js";
import { loadOrCreateKeypair } from "../chain/chain.js";
import { demoMandate } from "../core/mandate.js";
import { bold, dim, gecko, green, red, yellow } from "./common.js";

const g = gecko();
const m = demoMandate();
console.log(`${bold("CoinGecko tier")}  ${g.tier}${g.tier === "keyless" ? dim(" (GeckoTerminal, 30 calls/min; add COINGECKO_PRO_API_KEY to .env for Analyst endpoints)") : ""}`);
try {
  await g.get(`/networks/solana/pools/${m.pool}`, {});
  console.log(`${bold("pool endpoint")}   ${green("ok")}`);
} catch (e: any) {
  console.log(`${bold("pool endpoint")}   ${red(String(e.message ?? e))}`);
}
if (g.tier === "pro") {
  try {
    await g.get(`/networks/solana/pools/${m.pool}/liquidity_events`, { per_page: "1" });
    console.log(`${bold("liquidity_events")} ${green("ok")} ${dim("(R1 reads LP events directly)")}`);
  } catch (e: any) {
    console.log(`${bold("liquidity_events")} ${yellow(String(e.message ?? e))} ${dim("(R1 falls back to reserve snapshots)")}`);
  }
}
const payerPath = ".keys/devnet/payer.json";
if (existsSync(payerPath)) {
  const payer = loadOrCreateKeypair(payerPath);
  const rpc = process.env.SOLANA_DEVNET_RPC || "https://api.devnet.solana.com";
  try {
    const bal = await new Connection(rpc, "confirmed").getBalance(payer.publicKey);
    const ok = bal >= 300_000_000;
    console.log(`${bold("devnet payer")}    ${payer.publicKey.toBase58()} · ${(bal / 1e9).toFixed(3)} SOL ${ok ? green("enough for --devnet") : yellow("needs ~0.3 SOL from https://faucet.solana.com")}`);
  } catch (e: any) {
    console.log(`${bold("devnet payer")}    ${payer.publicKey.toBase58()} · ${red("RPC error: " + String(e.message ?? e))}`);
  }
} else console.log(`${bold("devnet payer")}    ${dim("none yet (npm run devnet:controls -- --devnet creates one)")}`);
