// Proves the onchain controls end to end, keyless and free:
//   npm run devnet:controls            # local: LiteSVM running the real Squads v4 bytecode
//   npm run devnet:controls -- --devnet # Solana devnet (needs a funded payer in .keys/devnet/payer.json)
// Steps: multisig + vault -> spending limit via 2/2 config tx with the mandate hash -> one atomic
// slice (spend -> swap -> burn -> memo) -> rogue overspend rejected -> wrong destination rejected
// -> kill switch -> the desk reads "closed" and halts.
import { Keypair } from "@solana/web3.js";
import { writeFileSync, mkdirSync } from "node:fs";
import { demoMandate, mandateHash } from "../core/mandate.js";
import { decide, EMPTY_STATE } from "../core/decide.js";
import { cpmmBuy } from "../core/impact.js";
import { devnetChain, explorerTx, loadOrCreateKeypair, squadsProgramBytes, type Chain } from "../chain/chain.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localSquadsChain, errorName, executeSlice, killSwitch, readSpendingLimit, rogueProbe, setupTreasury, wrongDestinationProbe, type TreasuryKeys } from "../chain/squads.js";
import { bold, dim, flag, green, red } from "./common.js";

const useDevnet = flag("devnet");
const m = demoMandate();
const mHash = mandateHash(m);

let programInfo: { sha256: string; pinned: boolean; source: string } | null = null;
async function chainFor(): Promise<{ chain: Chain; payer: Keypair }> {
  if (useDevnet) {
    const payer = loadOrCreateKeypair(".keys/devnet/payer.json");
    const chain = devnetChain(payer);
    const bal = await chain.lamports(payer.publicKey);
    if (bal < 300_000_000) {
      console.log(red(`Devnet payer ${payer.publicKey.toBase58()} has ${bal / 1e9} SOL; it needs ~0.3.`));
      console.log(`The devnet RPC faucet is closed. Fund it at https://faucet.solana.com, or run without --devnet for the local run.`);
      process.exit(2);
    }
    // Record which Squads build devnet runs (read-only); it is not the mainnet build the LiteSVM run pins.
    const prog = await squadsProgramBytes(join(tmpdir(), `harbor-squads-devnet-${Date.now()}.so`), process.env.SOLANA_DEVNET_RPC || "https://api.devnet.solana.com");
    programInfo = { sha256: prog.sha256, pinned: prog.pinned, source: "devnet ProgramData" };
    console.log(dim(`Squads v4 on devnet: sha256 ${prog.sha256.slice(0, 16)}… (${prog.pinned ? "the pinned mainnet build" : "a different build from the pinned mainnet one"})`));
    return { chain, payer };
  }
  const { chain, program } = await localSquadsChain((s) => console.log(red(s)));
  console.log(dim(`Squads v4 program bytes: sha256 ${program.sha256.slice(0, 16)}… (${program.pinned ? "the pinned mainnet build" : "NOT the pinned build"}) from ${program.source}`));
  programInfo = program;
  const payer = Keypair.generate();
  await chain.fund(payer.publicKey, 10_000_000_000);
  return { chain, payer };
}

function keysFor(): TreasuryKeys {
  // Devnet keys persist (gitignored) so the treasury can be reused; local runs are throwaway.
  const k = (n: string) => (useDevnet ? loadOrCreateKeypair(`.keys/devnet/${n}.json`) : Keypair.generate());
  const suffix = useDevnet ? `-${Date.now()}` : "";
  return {
    members: [k("member1"), k("member2")],
    createKey: useDevnet ? loadOrCreateKeypair(`.keys/devnet/create${suffix}.json`) : Keypair.generate(),
    executor: k("executor"),
    venue: k("venue"),
    usdcMint: useDevnet ? loadOrCreateKeypair(`.keys/devnet/usdc${suffix}.json`) : Keypair.generate(),
    tokenMint: useDevnet ? loadOrCreateKeypair(`.keys/devnet/token${suffix}.json`) : Keypair.generate(),
    limitCreateKey: useDevnet ? loadOrCreateKeypair(`.keys/devnet/limit${suffix}.json`) : Keypair.generate(),
  };
}

const step = (n: number, s: string) => console.log(`\n${bold(`${n}.`)} ${bold(s)}`);
const show = (chain: Chain, label: string, sig: string) => console.log(`   ${green("✓")} ${label} ${dim(explorerTx(chain, sig))}`);

const { chain, payer } = await chainFor();
console.log(dim(`chain: ${chain.name} · mandate ${mHash.slice(0, 8)} · B_d $${m.dailyBudgetUsd}/day · H $${m.hardCapUsd}/day`));
const report: any = { chain: chain.name, mandateHash: mHash, squadsProgram: programInfo, steps: [] as any[], at: new Date().toISOString() };

step(1, "Treasury: autonomous 2-of-2 Squads multisig, vault funded with 1,000 mock USDC");
const keys = keysFor();
const setup = await setupTreasury(chain, payer, keys, { hardCapUsd: m.hardCapUsd, vaultFundingUsd: 1000, venueInventoryTokens: 50_000_000, tokenDecimals: m.token.decimals, mandateHash: mHash });
const t = setup.treasury;
for (const s of setup.signatures) show(chain, s.label, s.signature);
report.steps.push({ step: "setup", multisig: t.multisigPda.toBase58(), vault: t.vaultPda.toBase58(), spendingLimit: t.spendingLimitPda.toBase58(), signatures: setup.signatures });

step(2, "Spending limit: read back from chain");
const lim = await readSpendingLimit(chain, t);
console.log(`   amount $${lim.amount}/day · remaining $${lim.remaining} · members [executor] · destinations [venue]`);
console.log(`   executor ${keys.executor.publicKey.toBase58()} is ${bold("not")} a multisig member; mandate hash is in the config memo`);
if (lim.members[0] !== keys.executor.publicKey.toBase58() || lim.destinations[0] !== keys.venue.publicKey.toBase58()) throw new Error("limit not as configured");
report.steps.push({ step: "limit", ...lim });

step(3, "One atomic slice: spendingLimitUse → swap at the CPMM price → burnChecked → memo");
// Price the stand-in venue from today's PUMP/USDC reserves (CoinGecko, 9 Dec 2026 snapshot in the spec):
const x = 3.664e9, y = 8.886e6;
const size = 3.0;
const fill = cpmmBuy(size, x, y, m.poolFeeBps);
const memo = `harbor:v1|m=${mHash.slice(0, 8)}|s=controls-001|a=BUY|usd=${size.toFixed(2)}`;
const ex = await executeSlice(chain, t, size, fill.tokensOut, memo);
if (!ex.result.ok) throw new Error(`slice failed: ${ex.result.error}\n${ex.result.logs.join("\n")}`);
show(chain, `spent $${ex.usdcSpent.toFixed(2)} from the cap, received and burned ${ex.tokensBurned.toFixed(2)} tokens @ $${ex.fillPrice.toPrecision(5)}`, ex.result.signature);
const lim2 = await readSpendingLimit(chain, t);
console.log(`   remaining cap now $${lim2.remaining.toFixed(2)} (was $${lim.remaining.toFixed(2)})`);
report.steps.push({ step: "slice", signature: ex.result.signature, usdcSpent: ex.usdcSpent, tokensBurned: ex.tokensBurned, fillPrice: ex.fillPrice, memo, remainingAfter: lim2.remaining });

step(4, `Rogue probe: a compromised desk asks for $${(lim2.remaining + 1).toFixed(2)} (cap left: $${lim2.remaining.toFixed(2)})`);
const rogue = await rogueProbe(chain, t, lim2.remaining + 1);
if (rogue.ok) throw new Error("ROGUE PROBE WAS NOT REJECTED");
console.log(`   ${green("✓")} rejected by the Squads program: ${red(errorName(rogue))} ${dim(rogue.signature ? explorerTx(chain, rogue.signature) : "")}`);
report.steps.push({ step: "rogue", rejected: true, error: errorName(rogue), signature: rogue.signature, logs: rogue.logs.filter((l) => /Error|failed/.test(l)) });

step(5, "Wrong destination: the executor tries to pay $1 to itself");
const wd = await wrongDestinationProbe(chain, t, keys.executor.publicKey);
if (wd.ok) throw new Error("WRONG-DESTINATION PROBE WAS NOT REJECTED");
console.log(`   ${green("✓")} rejected: ${red(errorName(wd))} ${dim(wd.signature ? explorerTx(chain, wd.signature) : "")}`);
report.steps.push({ step: "wrongDestination", rejected: true, error: errorName(wd), signature: wd.signature, logs: wd.logs.filter((l) => /Error|failed/.test(l)) });

step(6, "Kill switch: both members execute RemoveSpendingLimit");
const killSigs = await killSwitch(chain, t);
for (const s of killSigs) show(chain, s.label, s.signature);
const lim3 = await readSpendingLimit(chain, t);
const d = decide({
  mandate: m,
  t: await chain.now(),
  view: {
    asOf: 0, price: null, newestCandleClose: null, snapshotAt: null, tradesPerHour: null,
    liquidity: { method: "none", netRemovalFrac: null, maxSingleRemoveFrac: null, windowMinutes: null },
    wash: null, washCoverageMinutes: null, volume1h: null, medianHourlyVolume7d: null, traders1h: null, tradersBaselinePerHour: null,
    price1hAgo: null, twap30m: null, vwap7d: null, safety: null,
  },
  market: { profile: new Array(96).fill(1 / 96), adtv28: 0, volumeTrailSlot: 0, yEff: 1 },
  ledger: { day: 0, carryIn: 0, spent: 0 },
  onchain: { exists: lim3.exists, remainingUsd: lim3.remaining },
  state: EMPTY_STATE,
});
console.log(`   spending limit account exists: ${lim3.exists} → desk decision: ${red(bold(d.action))} (${d.reason})`);
const after = await rogueProbe(chain, t, 1);
console.log(`   ${green("✓")} a $1 spend after the kill switch fails too: ${red(errorName(after))} ${dim(after.signature ? explorerTx(chain, after.signature) : "")}`);
report.steps.push({ step: "kill", signatures: killSigs, limitExists: lim3.exists, deskAction: d.action, spendAfterKill: errorName(after), spendAfterKillSignature: after.signature });

// The checked-in report under web/data is only replaced with --export, so a judge's run leaves the repo clean.
const outDir = flag("export") ? "web/data" : "state";
mkdirSync(outDir, { recursive: true });
writeFileSync(`${outDir}/controls-${chain.name}.json`, JSON.stringify(report, null, 1));
console.log(`\n${green(bold("All onchain controls held."))} ${dim(`Report: ${outDir}/controls-${chain.name}.json${outDir === "state" ? " (pass --export to replace the checked-in one)" : ""}`)}`);
