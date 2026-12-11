// The desk loop. Every slot (15 min, at a random time inside the slot) it makes one decision on live
// CoinGecko data and then:
//   --exec paper  (default) books a paper fill at the CPMM price on live reserves
//   --exec local  runs the atomic slice through the real Squads v4 program in LiteSVM
//   --exec fork   settles each BUY on a mainnet fork: the pool's accounts re-read from mainnet at that moment, the
//                 real DAMM v2 program, Harbor's burner and the Squads v4 build in LiteSVM (DAMM v2 USDC pools only)
//   --exec devnet runs it on Solana devnet (funded payer needed). With --settle burner each BUY is the mainnet
//                 slice on devnet: the spending limit pays Harbor's burner (deployed immutable there), which buys
//                 through a Meteora DAMM v2 pool of test mints priced like the live pool and burns what it bought.
//                 Without it, BUYs settle on the test venue program.
// In local/devnet mode every decision (BUY, SKIP, WAIT, PAUSE) gets an onchain memo with its evidence
// hash, and every hour a memo commits the Merkle root of that hour's decisions, refusals included.
//   npm run desk -- --exec local --ticks 8 --interval 900
import { Keypair } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import { mandateHash } from "../core/mandate.js";
import { sliceIdFor } from "../core/decide.js";
import { merkleRoot } from "../core/hash.js";
import { freshMemory, marketFloorTokens, paperFill, bookFill, runTick, type FillRecord } from "../desk/tick.js";
import { DeskStore } from "../desk/store.js";
import { devnetChain, explorerTx, loadOrCreateKeypair, type Chain } from "../chain/chain.js";
import { localSquadsChain, executeSlice, memoTx, readSpendingLimit, setupTreasury, venueQuote, type Treasury } from "../chain/squads.js";
import { arg, bold, dim, gecko, green, loadMandate, printDecision, red, usd } from "./common.js";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { fetchPool } from "../data/market.js";
import { VENUE_PROGRAM_ID } from "../chain/venue.js";
import { BURNER_PROGRAM_ID } from "../chain/burner.js";
import { forkSlice, loadFork, refreshFork, setupForkTreasury, snapshotFork, type Fork } from "../chain/fork.js";
import { PublicKey } from "@solana/web3.js";
import { sleep } from "../data/gecko.js";
import { ensureDevnetDammPool } from "../chain/devnet-pool.js";
import { burnerPda, burnerSwapIx, dammSpotUsdc, decodeDammPool } from "../chain/burner.js";
import { setupBurnerTreasury, forkQuote, type BurnerVenue } from "../chain/fork.js";
import { spendIx, memoIx } from "../chain/squads.js";
import { createAssociatedTokenAccountIdempotentInstruction, createMintToCheckedInstruction } from "@solana/spl-token";

const m = loadMandate();
const mHash = mandateHash(m);
const exec = (arg("exec", "paper") as "paper" | "local" | "devnet" | "fork")!;
const ticks = Number(arg("ticks", "0")); // 0 = run forever
const interval = Number(arg("interval", String(m.slotMinutes * 60)));
const jitter = Number(arg("jitter", "180"));
const settle = arg("settle", "venue") as "venue" | "burner";
if (settle !== "venue" && settle !== "burner") throw new Error("--settle is venue or burner");
if (settle === "burner" && exec !== "devnet") throw new Error("--settle burner is for --exec devnet (the fork always settles through the burner)");
const g = gecko();
const store = new DeskStore(arg("state", `state/desk-${exec}`)!);
// Keep the mandate with its state so `verify --state` re-derives against exactly this mandate.
mkdirSync(store.dir, { recursive: true });
if (!existsSync(`${store.dir}/mandate.json`)) writeFileSync(`${store.dir}/mandate.json`, JSON.stringify(m, null, 2) + "\n");
let mem = store.loadMemory() ?? freshMemory(m);
if (mem.mandateHash !== mHash) throw new Error(`${store.dir} belongs to mandate ${mem.mandateHash.slice(0, 8)}, not ${mHash.slice(0, 8)}: refusing to run`);

let chain: Chain | null = null;
let treasury: Treasury | null = null;
let signer: Keypair | null = null;
let fork: Fork | null = null;
/** --settle burner: the devnet DAMM v2 pool the burner buys from. */
let burnerVenue: BurnerVenue | null = null;
if (exec === "fork") {
  const snapPath = `${store.dir}/fork-snapshot.json`;
  await snapshotFork(process.env.SOLANA_MAINNET_RPC || "https://api.mainnet-beta.solana.com", new PublicKey(m.pool), snapPath);
  fork = await loadFork(snapPath, (s) => console.log(red(s)));
  if (!fork.cfg.tokenMint.equals(new PublicKey(m.token.mint))) throw new Error("the mandate's pool does not trade the mandate's token");
  chain = fork.chain;
  const keys = { members: [Keypair.generate(), Keypair.generate()] as [Keypair, Keypair], createKey: Keypair.generate(), executor: Keypair.generate(), usdcMint: Keypair.generate(), tokenMint: Keypair.generate(), limitCreateKey: Keypair.generate() };
  treasury = (await setupForkTreasury(fork, Keypair.generate(), keys, m.hardCapUsd, 1000, mHash)).treasury;
  signer = treasury.keys.executor;
  console.log(dim(`mainnet fork: DAMM v2 sha256 ${fork.damm.sha256.slice(0, 16)}…${fork.damm.pinned ? " (pinned)" : " (NOT pinned)"}; each BUY re-reads the pool from mainnet and settles through the burner`));
}
if (exec !== "paper" && exec !== "fork") {
  // The venue pool starts at the live pool's reserves (CoinGecko), so its first fills sit at today's market.
  // Its reserves then move only with this desk's own buys; that drift is why fills on it are "settlement",
  // and the receipt's price claims come from the live market (Jupiter quote / CPMM on live reserves).
  const live = await fetchPool(g, m.pool);
  const qUsd = Number.isFinite(live.quotePriceUsd) ? live.quotePriceUsd : 1;
  const venue = { venueInventoryTokens: 1e9, venueReserves: { usdc: live.y * qUsd, tokens: live.x }, feeBps: m.poolFeeBps };
  if (exec === "local") {
    const local = await localSquadsChain((s) => console.log(red(s)));
    chain = local.chain;
    console.log(
      dim(`Squads v4 program bytes sha256 ${local.program.sha256.slice(0, 16)}… (${local.program.pinned ? "pinned mainnet build" : "NOT the pinned build"})`),
    );
    const payer = Keypair.generate();
    await chain.fund(payer.publicKey, 10e9);
    const keys = {
      members: [Keypair.generate(), Keypair.generate()] as [Keypair, Keypair],
      createKey: Keypair.generate(),
      executor: Keypair.generate(),
      usdcMint: Keypair.generate(),
      tokenMint: Keypair.generate(),
      limitCreateKey: Keypair.generate(),
    };
    treasury = (
      await setupTreasury(chain, payer, keys, {
        hardCapUsd: m.hardCapUsd,
        vaultFundingUsd: 1000,
        ...venue,
        tokenDecimals: m.token.decimals,
        mandateHash: mHash,
      })
    ).treasury;
  } else {
    const payer = loadOrCreateKeypair(".keys/devnet/payer.json");
    chain = devnetChain(payer);
    // Each state folder has its own treasury keys (gitignored), so a new run never reuses an old treasury.
    const k = (n: string) => loadOrCreateKeypair(`.keys/devnet/${basename(store.dir)}-${n}.json`);
    const keys = {
      members: [k("member1"), k("member2")] as [Keypair, Keypair],
      createKey: k("create"),
      executor: k("executor"),
      usdcMint: k("usdc"),
      tokenMint: k("token"),
      limitCreateKey: k("limit"),
    };
    const [msPda] = multisig.getMultisigPda({ createKey: keys.createKey.publicKey });
    if (settle === "burner") {
      const rpc = process.env.SOLANA_DEVNET_RPC || "https://api.devnet.solana.com";
      // The pool starts at the live pool's price, with the live pool's fee and its USDC depth (capped at $250k),
      // so the burner's fills sit near today's market. It then moves only with this desk's own buys.
      const price = live.y * qUsd / live.x;
      const poolUsdc = Math.min(250_000, Math.max(5_000, live.y * qUsd));
      if (!(await chain.accountData(msPda)) && (await chain.lamports(payer.publicKey)) < 4e8)
        throw new Error(`fund the devnet payer ${payer.publicKey.toBase58()} (~0.5 SOL) at https://faucet.solana.com`);
      const made = await ensureDevnetDammPool(chain, rpc, payer, keys.usdcMint, keys.tokenMint, { poolUsdc, priceUsdc: price, feeBps: m.poolFeeBps, tokenDecimals: m.token.decimals });
      for (const c of made.created) console.log(dim(`  ${c.label} ${explorerTx(chain, c.signature)}`));
      burnerVenue = { chain, cfg: { usdcMint: made.tokenB, tokenMint: made.tokenA, pool: made.pool }, pool: decodeDammPool((await chain.accountData(made.pool))!), tokenDecimals: m.token.decimals };
      if (!(await chain.accountData(msPda))) {
        const setup = await setupBurnerTreasury(burnerVenue, payer, keys, m.hardCapUsd, mHash, async (vaultUsdc, vaultPda) => {
          const r = await chain!.send(
            [createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, vaultUsdc, vaultPda, made.tokenB), createMintToCheckedInstruction(made.tokenB, vaultUsdc, payer.publicKey, 1000_000_000n, 6)],
            [payer],
          );
          if (!r.ok) throw new Error(`funding the vault failed: ${r.error}`);
        });
        for (const sg of setup.signatures) console.log(dim(`  ${sg.label} ${explorerTx(chain, sg.signature)}`));
        treasury = setup.treasury;
      } else {
        const { deriveTreasury } = await import("../chain/squads.js");
        treasury = { ...deriveTreasury(keys, m.token.decimals), venuePool: burnerPda(made.tokenB, made.tokenA, made.pool) };
      }
      // Before the first decision, the whole slice (limit → burner → DAMM v2 → burn → a full-length memo) is
      // simulated at $1: it fits in one transaction and the path works.
      const probe = `harbor:v1|m=${mHash.slice(0, 8)}|s=${sliceIdFor(mHash, Math.floor(Date.now() / 1000), m.slotMinutes)}|a=BUY|usd=100.00|e=${"0".repeat(64)}`;
      const sim = await chain.simulate([spendIx(treasury!, 1, probe.slice(0, 64)), burnerSwapIx(burnerVenue.cfg, burnerVenue.pool, 1n), memoIx(probe, treasury!.keys.executor.publicKey)], [treasury!.keys.executor]);
      if (!sim.ok) throw new Error(`the burner slice does not simulate: ${sim.error}\n${sim.logs.slice(-8).join("\n")}`);
      const spot = dammSpotUsdc(burnerVenue.pool, made.tokenB, m.token.decimals, 6);
      console.log(dim(`settling through the burner ${BURNER_PROGRAM_ID.toBase58()} on devnet: DAMM v2 pool ${made.pool.toBase58()} (test mints, spot $${spot.toPrecision(5)} vs live $${price.toPrecision(5)}, ${m.poolFeeBps} bps); a $1 slice simulates`));
    } else if (!(await chain.accountData(msPda))) {
      if ((await chain.lamports(payer.publicKey)) < 3e8)
        throw new Error(`fund the devnet payer ${payer.publicKey.toBase58()} (~0.5 SOL) at https://faucet.solana.com`);
      treasury = (
        await setupTreasury(chain, payer, keys, {
          hardCapUsd: m.hardCapUsd,
          vaultFundingUsd: 1000,
          ...venue,
          tokenDecimals: m.token.decimals,
          mandateHash: mHash,
        })
      ).treasury;
    } else {
      const { deriveTreasury } = await import("../chain/squads.js");
      treasury = deriveTreasury(keys, m.token.decimals);
    }
  }
  signer = treasury!.keys.executor;
}
if (chain && treasury) {
  const lim = await readSpendingLimit(chain, treasury!);
  mkdirSync(store.dir, { recursive: true });
  writeFileSync(
    `${store.dir}/treasury.json`,
    JSON.stringify(
      {
        multisig: treasury!.multisigPda.toBase58(),
        vault: treasury!.vaultPda.toBase58(),
        spendingLimit: treasury!.spendingLimitPda.toBase58(),
        executor: treasury!.keys.executor.publicKey.toBase58(),
        venueProgram: (exec === "fork" || burnerVenue ? BURNER_PROGRAM_ID : VENUE_PROGRAM_ID).toBase58(),
        venuePool: treasury!.venuePool.toBase58(),
        ...(burnerVenue ? { settlement: "burner", dammPool: burnerVenue.cfg.pool.toBase58() } : {}),
        mockUsdcMint: treasury!.usdcMint.toBase58(),
        mockTokenMint: treasury!.tokenMint.toBase58(),
        limit: lim,
        chain: exec === "fork" ? "fork" : chain.name,
        note:
          exec === "fork"
            ? "mainnet fork in LiteSVM: Squads v4 mainnet build, real DAMM v2 bytes, the pool's accounts re-read from mainnet before each BUY; state lives in this process"
            : chain.name === "local"
              ? "LiteSVM running the mainnet Squads v4 build (pinned sha256); state lives in this process"
              : burnerVenue
                ? "Solana devnet: the spending limit pays Harbor's burner, which buys through a DAMM v2 pool of test mints and burns"
                : "Solana devnet",
      },
      null,
      1,
    ),
  );
  console.log(dim(`treasury ${treasury!.multisigPda.toBase58()} on ${chain.name} · spending limit ${treasury!.spendingLimitPda.toBase58()}`));
}

// A root covers every decision of its hour so far. After a restart inside an hour, the leaves start from
// what the ledger already holds for that hour, so the next root still matches the whole hour.
const startHour = Math.floor(Date.now() / 3.6e6);
let hourLeaves: { hour: number; leaves: string[] } = {
  hour: startHour,
  leaves: store.records().filter((r) => Math.floor(r.t / 3600) === startHour).map((r) => r.evidenceHash),
};
// Roots from earlier runs of this desk are kept; this run appends to them.
const rootsPath = `${store.dir}/roots.json`;
const roots: { hour: string; root: string; decisions: number; signature: string | null }[] = existsSync(rootsPath)
  ? JSON.parse(readFileSync(rootsPath, "utf8"))
  : [];

// Write-ahead marker for a slice whose transaction is being sent. If the process dies between the
// transaction and the ledger write, the marker survives and the desk refuses to start on devnet until
// someone checks the explorer (--reconciled). In local mode the old chain died with the process.
const pendingPath = `${store.dir}/pending.json`;
if (existsSync(pendingPath)) {
  const p = JSON.parse(readFileSync(pendingPath, "utf8"));
  if (exec === "devnet" && !process.argv.includes("--reconciled")) {
    console.log(red(`slice ${p.sliceId} was being sent when the desk last stopped and is not in the ledger.`));
    console.log(red(`Check the executor's transactions on the explorer, then restart with --reconciled.`));
    process.exit(3);
  }
  console.log(dim(`clearing the pending marker for ${p.sliceId} (${exec === "local" ? "its local chain ended with that process" : "reconciled"})`));
  unlinkSync(pendingPath);
}

async function commitHour() {
  if (!hourLeaves.leaves.length) return;
  const root = merkleRoot(hourLeaves.leaves);
  const hourIso = new Date(hourLeaves.hour * 3600 * 1000).toISOString().slice(0, 13);
  let sig: string | null = null;
  if (chain && signer) {
    const r = await memoTx(chain, signer, `harbor:v1|m=${mHash.slice(0, 8)}|root|h=${hourIso}|n=${hourLeaves.leaves.length}|r=${root}`);
    sig = r.ok ? r.signature : null;
  }
  roots.push({ hour: hourIso, root, decisions: hourLeaves.leaves.length, signature: sig });
  mkdirSync(store.dir, { recursive: true });
  writeFileSync(`${store.dir}/roots.json`, JSON.stringify(roots, null, 1));
  console.log(dim(`  hourly commit ${hourIso}: root ${root.slice(0, 16)}… over ${hourLeaves.leaves.length} decisions ${sig ? explorerTx(chain!, sig) : ""}`));
}

// Ctrl-C / kill: commit the open hour's root before exiting, so the last decisions are never left outside a root.
// If a tick is mid-flight, finish it first.
let busy = false;
let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    if (busy) return console.log(dim(`${sig}: stopping after this tick`));
    await commitHour();
    process.exit(0);
  });

for (let n = 0; ticks === 0 || n < ticks; n++) {
  if (stopping) break;
  busy = true;
  const tickStarted = Date.now();
  const t = Math.floor(Date.now() / 1000);
  const hour = Math.floor(t / 3600);
  if (hour !== hourLeaves.hour) {
    await commitHour();
    hourLeaves = { hour, leaves: [] };
  }
  console.log(`\n${dim(new Date(t * 1000).toISOString())}`);
  // LiteSVM's clock only moves when told to; keep it on wall time so Squads' daily period resets as it would onchain.
  if (chain?.warp) {
    const lag = t - (await chain.now());
    if (lag > 0) await chain.warp(lag);
  }
  // One decision per slot: if this slot is already in the ledger, don't fetch, decide or touch memory.
  const thisSlice = sliceIdFor(mHash, t, m.slotMinutes);
  if (store.hasSlice(thisSlice)) {
    console.log(dim(`slot ${thisSlice} already decided; skipping (idempotent)`));
  } else
    try {
      const res = await runTick(m, mem, t, {
        gecko: g,
        jupiterKey: process.env.JUPITER_API_KEY || undefined,
        readCap: async (ledger) => {
          if (!chain || !treasury) return { exists: true, remainingUsd: Math.max(0, m.hardCapUsd - ledger.spent) };
          const l = await readSpendingLimit(chain, treasury);
          return { exists: l.exists, remainingUsd: l.remaining };
        },
        log: (s) => console.error(dim(s)),
      });
      const r = res.record;
      {
        mem = res.memory;
        if (r.action === "BUY" && r.decision.sizing && r.market.price) {
          const size = r.decision.sizing.size;
          // The receipt: this size at decision time on the live market (Jupiter quote if recorded, else CPMM on live reserves).
          let fill: FillRecord = paperFill(res.raw, size, m.poolFeeBps, m.slotMinutes, r.quote ? Number(r.quote.outAmount) / 10 ** m.token.decimals : null);
          if (chain && treasury) {
            // Settlement on the venue pool. The floor comes from the market, not the venue: at least what this size
            // buys at the live pool's mid after its fee, less the slippage R6 approved for it. A venue worse than that fails the
            // whole slice (nothing moves) and the decision is booked as a skip.
            const tokens = marketFloorTokens(size, fill.arrivalPrice, m.poolFeeBps, r.decision.slippageBps ?? m.guards.slippageMaxBps);
            if (burnerVenue) {
              burnerVenue.pool = decodeDammPool((await chain.accountData(burnerVenue.cfg.pool))!);
              const q = Number(await forkQuote(burnerVenue, treasury, size)) / 10 ** m.token.decimals;
              if (q < tokens) console.log(dim(`  the pool quotes ${q.toFixed(2)} tokens, under the market floor ${tokens.toFixed(2)}: the slice will fail`));
            } else if (!fork) {
              const venueTokens = await venueQuote(chain, treasury, size);
              if (venueTokens < tokens) console.log(dim(`  the venue quotes ${venueTokens.toFixed(2)} tokens, under the market floor ${tokens.toFixed(2)}: the slice will fail`));
            }
            const memo = `harbor:v1|m=${mHash.slice(0, 8)}|s=${r.sliceId}|a=BUY|usd=${size.toFixed(2)}|e=${r.evidenceHash}`;
            writeFileSync(pendingPath, JSON.stringify({ sliceId: r.sliceId, at: new Date().toISOString(), usd: size }));
            let forkSlot = 0;
            const ex = fork || burnerVenue
              ? await (async () => {
                  if (fork) forkSlot = await refreshFork(fork!);
                  const s = await forkSlice(fork ?? burnerVenue!, treasury!, size, BigInt(Math.floor(tokens * 10 ** m.token.decimals)), memo);
                  return { result: s.result, usdcSpent: s.usdcSpent, tokensBurned: s.supplyBurned, fillPrice: s.fillPrice, memo };
                })()
              : await executeSlice(chain, treasury, size, tokens, memo);
            if (ex.result.unconfirmed) {
              // It may have landed: keep the write-ahead marker (with the signature) and stop, rather than book it as a skip.
              writeFileSync(pendingPath, JSON.stringify({ sliceId: r.sliceId, at: new Date().toISOString(), usd: size, signature: ex.result.signature }));
              throw new Error(`slice ${ex.result.signature} sent but not confirmed; check it on the explorer`);
            }
            if (!ex.result.ok) {
              console.log(red(`  slice transaction failed: ${ex.result.error}`));
              r.action = "SKIP";
              mem.totals.skips += 1; // runTick counted it as the BUY it decided
              // Keep the program's own error, not the RPC's whole simulation log.
              const anchor = /Error Code: (\w+)\. Error Number: (\d+)\. Error Message: ([^."]+)/.exec(String(ex.result.error));
              r.reason = `execution failed: ${anchor ? `${anchor[1]} (${anchor[2]}), ${anchor[3]}` : String(ex.result.error).split("\n")[0]}`;
              // A slice refused in preflight never reaches the chain, so its memo didn't either: memo the SKIP on its own.
              if (!fork && signer) {
                const text = `harbor:v1|m=${mHash.slice(0, 8)}|s=${r.sliceId}|a=SKIP|e=${r.evidenceHash}`;
                const mr = await memoTx(chain, signer, text);
                if (mr.ok) r.memo = { signature: mr.signature, cluster: chain.name, text };
              }
            } else {
              fill = {
                ...fill,
                mode: exec,
                spentUsd: ex.usdcSpent,
                burned: ex.tokensBurned,
                settlement: {
                  venue: fork
                    ? `mainnet fork at slot ${forkSlot}: DAMM v2 pool ${m.pool} via the burner`
                    : burnerVenue
                      ? `devnet DAMM v2 pool ${burnerVenue.cfg.pool.toBase58()} via the burner`
                      : `${chain.name} venue pool ${treasury.venuePool.toBase58()}`,
                  price: ex.fillPrice,
                  tokensBurned: ex.tokensBurned,
                },
                signature: ex.result.signature,
              };
              r.memo = { signature: ex.result.signature, cluster: chain.name, text: memo };
            }
          }
          if (r.action === "BUY") {
            r.fill = fill;
            mem = bookFill(mem, fill);
          }
        } else if (chain && signer) {
          const text = `harbor:v1|m=${mHash.slice(0, 8)}|s=${r.sliceId}|a=${r.action}|e=${r.evidenceHash}`;
          const mr = await memoTx(chain, signer, text);
          if (mr.ok) r.memo = { signature: mr.signature, cluster: chain.name, text };
        }
        printDecision(r.decision);
        if (r.fill)
          console.log(
            green(
              `  ${r.fill.mode} fill ${usd(r.fill.spentUsd)}: on the live market ${r.fill.tokensOut.toFixed(2)} ${m.token.symbol} @ $${r.fill.fillPrice.toPrecision(5)} (${r.fill.priceSource}, IS ${r.fill.isBps.toFixed(1)} bps vs mid)${r.fill.settlement ? `; settled ${fork || burnerVenue ? "through the burner" : "on the venue pool"}: ${r.fill.settlement.tokensBurned.toFixed(2)} burned` : ""}`,
            ),
          );
        if (r.memo) console.log(dim(`  memo ${explorerTx(chain!, r.memo.signature)}`));
        store.append(r, res.raw);
        store.saveMemory(mem);
        if (existsSync(pendingPath)) unlinkSync(pendingPath);
        hourLeaves.leaves.push(r.evidenceHash);
      }
    } catch (e) {
      const pending = existsSync(pendingPath);
      console.log(
        red(`tick failed (no decision recorded${pending ? "; a slice may have been sent: see pending.json" : ", nothing sent"}): ${(e as Error).message}`),
      );
      if (pending && exec === "devnet") process.exit(3);
    }
  busy = false;
  if (stopping || (ticks !== 0 && n === ticks - 1)) break;
  const slotSec = m.slotMinutes * 60;
  let wait: number;
  if (interval === slotSec) {
    // One decision in every slot: the slot after the one this tick started in, at a random offset inside it, so
    // the time is hard to predict but no slot is skipped. Counting from the clock after the tick skipped one when
    // a slice that started near a slot's end confirmed after it (verify lists such gaps).
    const next = (Math.floor(tickStarted / 1000 / slotSec) + 1) * slotSec;
    const left = (next + slotSec - 60) * 1000 - Date.now(); // time left to decide inside that slot
    const offset = jitter ? Math.random() * Math.min(2 * jitter, slotSec - 120) : 0;
    wait = Math.min((next + offset) * 1000 - Date.now(), Math.max(0, left - 5000));
  } else wait = interval * 1000 + (jitter ? Math.round((Math.random() * 2 - 1) * jitter * 1000) : 0);
  await sleep(Math.max(interval === slotSec ? 0 : 5000, wait));
}
await commitHour();
console.log(
  bold(
    `\ndesk stopped · spent ${usd(mem.totals.spentUsd)} · burned ${mem.totals.tokensBurned.toFixed(2)} ${m.token.symbol} · buys ${mem.totals.buys}, skips ${mem.totals.skips}, waits ${mem.totals.waits}`,
  ),
);
