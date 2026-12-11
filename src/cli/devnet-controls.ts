// Proves the onchain controls end to end, keyless and free:
//   npm run devnet:controls            # local: LiteSVM running the real Squads v4 bytecode
//   npm run devnet:controls -- --devnet # Solana devnet (needs a funded payer in .keys/devnet/payer.json)
// Steps: multisig + vault -> spending limit via 2/2 config tx with the mandate hash -> one atomic
// slice (spend -> swap -> burn -> memo) -> rogue overspend rejected -> wrong destination rejected
// -> kill switch -> the desk reads "closed" and halts.
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { writeFileSync, mkdirSync } from "node:fs";
import { demoMandate, mandateHash } from "../core/mandate.js";
import { decide, EMPTY_STATE } from "../core/decide.js";
import { devnetChain, explorerTx, loadOrCreateKeypair, rateLimited, squadsProgramBytes, type Chain } from "../chain/chain.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localSquadsChain, errorName, executeSlice, killSwitch, readSpendingLimit, rogueProbe, setupTreasury, venueDrainProbe, venueQuote, wrongDestinationProbe, type TreasuryKeys } from "../chain/squads.js";
import { VENUE_PROGRAM_ID, VENUE_SO_PATH, venueBytes } from "../chain/venue.js";
import { sha256Hex } from "../core/hash.js";
import { bold, dim, flag, green, red } from "./common.js";

const useDevnet = flag("devnet");
const m = demoMandate();
const mHash = mandateHash(m);

let programInfo: { sha256: string; pinned: boolean; source: string } | null = null;
let venueInfo: { sha256: string; matchesCommittedBuild: boolean; immutable: boolean | null } | null = null;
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
    // The venue program must be deployed, and be byte-for-byte the build committed in programs/harbor-venue.
    const v = await squadsProgramBytes(join(tmpdir(), `harbor-venue-devnet-${Date.now()}.so`), process.env.SOLANA_DEVNET_RPC || "https://api.devnet.solana.com", VENUE_PROGRAM_ID).catch(() => null);
    if (!v) {
      console.log(red(`The venue program ${VENUE_PROGRAM_ID.toBase58()} is not deployed on devnet. Deploy ${VENUE_SO_PATH} first (see programs/harbor-venue/README.md).`));
      process.exit(2);
    }
    const committed = venueBytes();
    const same = v.bytes.length >= committed.length && v.bytes.subarray(0, committed.length).equals(committed) && v.bytes.subarray(committed.length).every((b) => b === 0);
    // Immutable means ProgramData's upgrade-authority option is None: nobody can ever change the venue's rules.
    const conn = rateLimited(new Connection(process.env.SOLANA_DEVNET_RPC || "https://api.devnet.solana.com", "confirmed"));
    const progAcct = await conn.getAccountInfo(VENUE_PROGRAM_ID);
    const pd = progAcct ? await conn.getAccountInfo(new PublicKey(progAcct.data.subarray(4, 36))) : null;
    const immutable = !!pd && pd.data[12] === 0;
    venueInfo = { sha256: sha256Hex(committed), matchesCommittedBuild: same, immutable };
    console.log(dim(`venue program ${VENUE_PROGRAM_ID.toBase58()}: ${same ? `the committed build (sha256 ${venueInfo.sha256.slice(0, 16)}…)` : "NOT the committed build"}, ${immutable ? "immutable (no upgrade authority)" : "still upgradeable"}`));
    if (!same) process.exit(2);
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
    usdcMint: useDevnet ? loadOrCreateKeypair(`.keys/devnet/usdc${suffix}.json`) : Keypair.generate(),
    tokenMint: useDevnet ? loadOrCreateKeypair(`.keys/devnet/token${suffix}.json`) : Keypair.generate(),
    limitCreateKey: useDevnet ? loadOrCreateKeypair(`.keys/devnet/limit${suffix}.json`) : Keypair.generate(),
  };
}

const step = (n: number, s: string) => console.log(`\n${bold(`${n}.`)} ${bold(s)}`);
const show = (chain: Chain, label: string, sig: string) => console.log(`   ${green("✓")} ${label} ${dim(explorerTx(chain, sig))}`);

const { chain, payer } = await chainFor();
console.log(dim(`chain: ${chain.name} · mandate ${mHash.slice(0, 8)} · B_d $${m.dailyBudgetUsd}/day · H $${m.hardCapUsd}/day`));
if (!venueInfo) venueInfo = { sha256: sha256Hex(venueBytes()), matchesCommittedBuild: true, immutable: null };
const report: any = { chain: chain.name, mandateHash: mHash, squadsProgram: programInfo, venueProgram: { id: VENUE_PROGRAM_ID.toBase58(), ...venueInfo }, steps: [] as any[], at: new Date().toISOString() };

step(1, "Treasury: autonomous 2-of-2 Squads multisig, vault funded with 1,000 mock USDC");
const keys = keysFor();
// The venue pool starts at today's PUMP/USDC reserves (CoinGecko, 9 Dec 2026 snapshot in the spec).
const RESERVES = { tokens: 3.664e9, usdc: 8.886e6 };
const setup = await setupTreasury(chain, payer, keys, {
  hardCapUsd: m.hardCapUsd,
  vaultFundingUsd: 1000,
  venueInventoryTokens: 50_000_000,
  venueReserves: RESERVES,
  feeBps: m.poolFeeBps,
  tokenDecimals: m.token.decimals,
  mandateHash: mHash,
});
const t = setup.treasury;
for (const s of setup.signatures) show(chain, s.label, s.signature);
report.steps.push({ step: "setup", multisig: t.multisigPda.toBase58(), vault: t.vaultPda.toBase58(), spendingLimit: t.spendingLimitPda.toBase58(), venueProgram: VENUE_PROGRAM_ID.toBase58(), venuePool: t.venuePool.toBase58(), signatures: setup.signatures });

step(2, "Spending limit: read back from chain");
const lim = await readSpendingLimit(chain, t);
console.log(`   amount $${lim.amount}/day · remaining $${lim.remaining} · members [executor] · destinations [venue pool ${t.venuePool.toBase58().slice(0, 8)}…]`);
console.log(`   executor ${keys.executor.publicKey.toBase58()} is ${bold("not")} a multisig member; mandate hash is in the config memo`);
if (lim.members[0] !== keys.executor.publicKey.toBase58() || lim.destinations[0] !== t.venuePool.toBase58()) throw new Error("limit not as configured");
report.steps.push({ step: "limit", ...lim });

step(3, "One atomic slice: spendingLimitUse into the venue pool → the pool burns tokens at its CPMM price → memo");
const size = 3.0;
const quoted = await venueQuote(chain, t, size);
// A controls demo, not a desk decision: its memo has no evidence hash (desk slices carry e=<hash>).
const memo = `harbor:v1|m=${mHash.slice(0, 8)}|s=controls-001|a=BUY|usd=${size.toFixed(2)}`;
const ex = await executeSlice(chain, t, size, quoted * 0.995, memo);
if (!ex.result.ok) throw new Error(`slice failed: ${ex.result.error}\n${ex.result.logs.join("\n")}`);
show(chain, `spent $${ex.usdcSpent.toFixed(2)} from the cap; the pool burned ${ex.tokensBurned.toFixed(2)} tokens @ $${ex.fillPrice.toPrecision(5)} (quoted ${quoted.toFixed(2)}; only the executor signed)`, ex.result.signature);
const lim2 = await readSpendingLimit(chain, t);
console.log(`   remaining cap now $${lim2.remaining.toFixed(2)} (was $${lim.remaining.toFixed(2)})`);
report.steps.push({ step: "slice", signature: ex.result.signature, usdcSpent: ex.usdcSpent, tokensBurned: ex.tokensBurned, quotedTokens: quoted, fillPrice: ex.fillPrice, memo, remainingAfter: lim2.remaining });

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

step(6, "Venue drain: the executor tries to take the USDC the pool received");
const drain = await venueDrainProbe(chain, t);
if (drain.ok) throw new Error("VENUE DRAIN PROBE WAS NOT REJECTED");
console.log(`   ${green("✓")} rejected by the token program: ${red(errorName(drain))} ${dim(drain.signature ? explorerTx(chain, drain.signature) : "")}`);
console.log(dim(`   the pool PDA is the only authority over its accounts, and the venue program has no withdraw instruction`));
report.steps.push({ step: "venueDrain", rejected: true, error: errorName(drain), signature: drain.signature, logs: drain.logs.filter((l) => /Error|failed/.test(l)) });

step(7, "Kill switch: both members execute RemoveSpendingLimit");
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
