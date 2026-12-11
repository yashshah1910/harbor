// A mainnet fork in LiteSVM: the real Meteora DAMM v2 program bytes and one real pool's accounts (pool, both
// vaults, both mints) copied from mainnet at one slot, plus the Squads v4 mainnet build and Harbor's burner.
// It runs the mainnet slice end to end: spendingLimitUse (vault → burner) → burner swaps through the real
// pool by CPI → burns what it bought → memo. Read-only against mainnet: nothing is signed there.
import * as multisig from "@sqds/multisig";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { ACCOUNT_SIZE, AccountLayout, MintLayout, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { programBytes, type Chain, type SendResult } from "./chain.js";
import { BURNER_PROGRAM_ID, DAMM_V2, burnerAtas, burnerBytes, burnerInitIx, burnerPda, burnerSwapIx, decodeDammPool, type BurnerCfg, type DammPool } from "./burner.js";
import { configChange, createMultisig, localSquadsChain, memoIx, must, spendIx, tokenBalance, type Treasury, type TreasuryKeys } from "./squads.js";

export const MAINNET_USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
/** sha256 of Meteora DAMM v2's program bytes on mainnet-beta, as read on 11 Dec 2026. */
export const DAMM_V2_MAINNET_SHA256 = "967ff9fb161eec2e62f66d2c899100739fb747c445f697b8625c86b31b9a2022";
export const DAMM_CACHE = "data/cache/damm_v2_mainnet.so";

export interface ForkSnapshot {
  pool: string;
  note: string;
  slot: number;
  unixTimestamp: number;
  accounts: { pubkey: string; owner: string; lamports: number; data: string }[];
  /** CoinGecko's view of the same pool when the snapshot was taken, to compare the fork's fill against. */
  gecko?: { basePriceUsd: number; quotePriceUsd: number; reserveUsd: number; baseSymbol: string; x: number; y: number; fetchedAt: string; sha256: string };
}

/** Reads a DAMM v2 USDC pool's accounts from mainnet (read-only) into a snapshot file. */
export async function snapshotFork(rpc: string, pool: PublicKey, out: string, gecko?: ForkSnapshot["gecko"]): Promise<ForkSnapshot> {
  const conn = new Connection(rpc, "confirmed");
  const slot = await conn.getSlot("confirmed");
  const poolInfo = await conn.getAccountInfo(pool, { minContextSlot: slot });
  if (!poolInfo || !poolInfo.owner.equals(DAMM_V2)) throw new Error(`${pool.toBase58()} is not a DAMM v2 pool`);
  const p = decodeDammPool(Buffer.from(poolInfo.data));
  if (!p.tokenAMint.equals(MAINNET_USDC) && !p.tokenBMint.equals(MAINNET_USDC)) throw new Error("the pool does not trade against USDC");
  const keys = [pool, p.tokenAVault, p.tokenBVault, p.tokenAMint, p.tokenBMint];
  const res = await conn.getMultipleAccountsInfoAndContext(keys, "confirmed");
  const snap: ForkSnapshot = {
    pool: pool.toBase58(),
    note: "Mainnet accounts read at one slot (public data). The fork replays the real DAMM v2 program on them.",
    slot: res.context.slot,
    unixTimestamp: Math.floor(Date.now() / 1000),
    accounts: res.value.map((a, i) => {
      if (!a) throw new Error(`account ${keys[i].toBase58()} missing`);
      return { pubkey: keys[i].toBase58(), owner: a.owner.toBase58(), lamports: a.lamports, data: Buffer.from(a.data).toString("base64") };
    }),
    gecko,
  };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(snap, null, 1) + "\n");
  return snap;
}

export interface Fork {
  chain: Chain;
  snap: ForkSnapshot;
  pool: DammPool;
  cfg: BurnerCfg;
  tokenDecimals: number;
  damm: { sha256: string; pinned: boolean };
}

export async function loadFork(snapPath: string, log: (s: string) => void = () => {}): Promise<Fork> {
  const snap: ForkSnapshot = JSON.parse(readFileSync(snapPath, "utf8"));
  const damm = await programBytes(DAMM_CACHE, "https://api.mainnet-beta.solana.com", DAMM_V2, DAMM_V2_MAINNET_SHA256);
  if (!damm.pinned) log(`warning: DAMM v2 program bytes sha256 ${damm.sha256} differ from the pinned mainnet build ${DAMM_V2_MAINNET_SHA256}`);
  const { chain } = await localSquadsChain(log, [
    { programId: DAMM_V2, bytes: damm.bytes },
    { programId: BURNER_PROGRAM_ID, bytes: burnerBytes() },
  ]);
  for (const a of snap.accounts) await chain.setAccount!(new PublicKey(a.pubkey), Buffer.from(a.data, "base64"), new PublicKey(a.owner), a.lamports);
  await chain.setClock!(snap.unixTimestamp, snap.slot);
  const pool = decodeDammPool(Buffer.from(snap.accounts[0].data, "base64"));
  const usdcIsA = pool.tokenAMint.equals(MAINNET_USDC);
  const tokenMint = usdcIsA ? pool.tokenBMint : pool.tokenAMint;
  const mintAcct = snap.accounts.find((a) => a.pubkey === tokenMint.toBase58())!;
  const ownerOf = (mint: PublicKey) => new PublicKey(snap.accounts.find((a) => a.pubkey === mint.toBase58())!.owner);
  const cfg: BurnerCfg = { usdcMint: MAINNET_USDC, tokenMint, pool: new PublicKey(snap.pool), usdcTokenProgram: ownerOf(MAINNET_USDC), tokenProgram: ownerOf(tokenMint) };
  const tokenDecimals = MintLayout.decode(Buffer.from(mintAcct.data, "base64")).decimals;
  return { chain, snap, pool, cfg, tokenDecimals, damm: { sha256: damm.sha256, pinned: damm.pinned } };
}

/**
 * Re-reads the pool's five accounts from mainnet (read-only) and writes them into the fork at the current slot,
 * so the next slice executes against the pool as it is now. Earlier fork buys are overwritten by the market.
 */
export async function refreshFork(f: Fork, rpc = process.env.SOLANA_MAINNET_RPC || "https://api.mainnet-beta.solana.com"): Promise<number> {
  const keys = f.snap.accounts.map((a) => new PublicKey(a.pubkey));
  const res = await new Connection(rpc, "confirmed").getMultipleAccountsInfoAndContext(keys, "confirmed");
  res.value.forEach((a, i) => {
    if (!a) throw new Error(`account ${keys[i].toBase58()} missing on mainnet`);
  });
  for (let i = 0; i < keys.length; i++) await f.chain.setAccount!(keys[i], Buffer.from(res.value[i]!.data), res.value[i]!.owner, res.value[i]!.lamports);
  await f.chain.setClock!(Math.floor(Date.now() / 1000), res.context.slot);
  f.pool = decodeDammPool(Buffer.from(res.value[0]!.data));
  return res.context.slot;
}

export async function mintSupply(chain: Chain, mint: PublicKey): Promise<bigint> {
  const d = await chain.accountData(mint);
  if (!d) throw new Error("mint not found");
  return MintLayout.decode(d).supply;
}

/** A burner venue on any chain: the DAMM v2 pool it buys from, and the mints it was created for. */
export type BurnerVenue = Pick<Fork, "chain" | "cfg" | "pool" | "tokenDecimals">;

/**
 * A treasury that pays the burner: autonomous 2-of-2 Squads multisig, its vault funded with USDC by `fundVault`,
 * the burner, and a spending limit whose only destination is the burner.
 */
export async function setupBurnerTreasury(
  v: BurnerVenue,
  payer: Keypair,
  keys: TreasuryKeys,
  hardCapUsd: number,
  mandateHash: string,
  fundVault: (vaultUsdc: PublicKey, vaultPda: PublicKey) => Promise<void>,
) {
  const { chain, cfg } = v;
  const [multisigPda] = multisig.getMultisigPda({ createKey: keys.createKey.publicKey });
  const [vaultPda] = multisig.getVaultPda({ multisigPda, index: 0 });
  const [spendingLimitPda] = multisig.getSpendingLimitPda({ multisigPda, createKey: keys.limitCreateKey.publicKey });
  const burner = burnerPda(cfg.usdcMint, cfg.tokenMint, cfg.pool);
  const t: Treasury = { multisigPda, vaultPda, spendingLimitPda, usdcMint: cfg.usdcMint, tokenMint: cfg.tokenMint, usdcDecimals: 6, tokenDecimals: v.tokenDecimals, venuePool: burner, keys };
  const sigs: { label: string; signature: string }[] = [];
  for (const k of [...keys.members, keys.executor]) await chain.fund(k.publicKey, 50_000_000);
  sigs.push(await createMultisig(chain, payer, t));
  const vaultUsdc = getAssociatedTokenAddressSync(cfg.usdcMint, vaultPda, true, cfg.usdcTokenProgram);
  await fundVault(vaultUsdc, vaultPda);
  // initialize is init_if_needed on the token accounts but plain init on the burner itself: one per (USDC, token, pool).
  if (!(await chain.accountData(burner)))
    sigs.push({ label: "burner created", signature: must(await chain.send([burnerInitIx(payer.publicKey, cfg)], [payer]), "burner init").signature });
  sigs.push(
    ...(await configChange(
      chain,
      t,
      [
        {
          __kind: "AddSpendingLimit",
          createKey: keys.limitCreateKey.publicKey,
          vaultIndex: 0,
          mint: cfg.usdcMint,
          amount: Math.round(hardCapUsd * 1e6),
          period: multisig.types.Period.Day,
          members: [keys.executor.publicKey],
          destinations: [burner],
        },
      ],
      `harbor:mandate:${mandateHash}`,
    )),
  );
  return { treasury: t, signatures: sigs, vaultUsdc };
}

/**
 * A treasury on the fork: the vault's USDC token account is written directly (nobody can mint real USDC on a
 * fork).
 */
export async function setupForkTreasury(f: Fork, payer: Keypair, keys: TreasuryKeys, hardCapUsd: number, vaultUsd: number, mandateHash: string) {
  await f.chain.fund(payer.publicKey, 10_000_000_000);
  return setupBurnerTreasury(f, payer, keys, hardCapUsd, mandateHash, async (vaultUsdc, vaultPda) => {
    const acct = Buffer.alloc(ACCOUNT_SIZE);
    AccountLayout.encode(
      { mint: f.cfg.usdcMint, owner: vaultPda, amount: BigInt(Math.round(vaultUsd * 1e6)), delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default },
      acct,
    );
    await f.chain.setAccount!(vaultUsdc, acct, f.cfg.usdcTokenProgram ?? TOKEN_PROGRAM_ID, await f.chain.rentExempt(ACCOUNT_SIZE));
  });
}

export interface ForkSlice {
  result: SendResult;
  usdcSpent: number;
  bought: number;
  supplyBurned: number;
  poolUsdcIn: number;
  fillPrice: number;
}

/** What the pool would return for `sizeUsd` right now: the same slice simulated with a floor of 1 atomic unit. */
export async function forkQuote(f: BurnerVenue, t: Treasury, sizeUsd: number): Promise<bigint> {
  const r = await f.chain.simulate([spendIx(t, sizeUsd), burnerSwapIx(f.cfg, f.pool, 1n)], [t.keys.executor]);
  const m = r.logs.join("\n").match(/harbor-burner: in=\d+ bought=(\d+)/);
  if (!r.ok || !m) throw new Error(`quote failed: ${r.error}\n${r.logs.slice(-6).join("\n")}`);
  return BigInt(m[1]);
}

/**
 * What the real pool would give the burner for `sizeUsd`, with no cap in the way: the burner's USDC account is
 * written with that balance, the swap simulated, and the account put back. Measures DAMM v2's own price impact
 * at sizes the $30/day cap never reaches.
 */
export async function forkImpactQuote(f: Fork, sizeUsd: number, feePayer: Keypair): Promise<bigint> {
  const { usdc, burner } = burnerAtas(f.cfg);
  const prog = f.cfg.usdcTokenProgram ?? TOKEN_PROGRAM_ID;
  const lamports = await f.chain.rentExempt(ACCOUNT_SIZE);
  const write = (amount: bigint) => {
    const acct = Buffer.alloc(ACCOUNT_SIZE);
    AccountLayout.encode(
      { mint: f.cfg.usdcMint, owner: burner, amount, delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default },
      acct,
    );
    return f.chain.setAccount!(usdc, acct, prog, lamports);
  };
  await write(BigInt(Math.round(sizeUsd * 1e6)));
  try {
    const r = await f.chain.simulate([burnerSwapIx(f.cfg, f.pool, 1n)], [feePayer]);
    const m = r.logs.join("\n").match(/harbor-burner: in=\d+ bought=(\d+)/);
    if (!r.ok || !m) throw new Error(`impact quote failed: ${r.error}\n${r.logs.slice(-6).join("\n")}`);
    return BigInt(m[1]);
  } finally {
    await write(0n);
  }
}

/** The mainnet slice: spendingLimitUse → burner (swap through the real pool, burn) → memo, executor signs alone. */
export async function forkSlice(
  f: BurnerVenue,
  t: Treasury,
  sizeUsd: number,
  minOut: bigint,
  memo: string,
  ixOver: Parameters<typeof burnerSwapIx>[3] = {},
  opts: { skipPreflight?: boolean } = {},
): Promise<ForkSlice> {
  const { chain, cfg, pool } = f;
  const usdcVault = cfg.usdcMint.equals(pool.tokenAMint) ? pool.tokenAVault : pool.tokenBVault;
  const vaultUsdc = getAssociatedTokenAddressSync(cfg.usdcMint, t.vaultPda, true, cfg.usdcTokenProgram);
  const before = { vault: await tokenBalance(chain, vaultUsdc), supply: await mintSupply(chain, cfg.tokenMint), pool: await tokenBalance(chain, usdcVault) };
  const result = await chain.send([spendIx(t, sizeUsd, memo.slice(0, 64)), burnerSwapIx(cfg, pool, minOut, ixOver), memoIx(memo, t.keys.executor.publicKey)], [t.keys.executor], opts);
  if (!result.ok) return { result, usdcSpent: 0, bought: 0, supplyBurned: 0, poolUsdcIn: 0, fillPrice: NaN };
  const after = { vault: await tokenBalance(chain, vaultUsdc), supply: await mintSupply(chain, cfg.tokenMint), pool: await tokenBalance(chain, usdcVault) };
  const m = result.logs.join("\n").match(/harbor-burner: in=(\d+) bought=(\d+) burned=(\d+)/);
  const usdcSpent = Number(before.vault - after.vault) / 1e6;
  const bought = m ? Number(m[2]) / 10 ** f.tokenDecimals : NaN;
  return { result, usdcSpent, bought, supplyBurned: Number(before.supply - after.supply) / 10 ** f.tokenDecimals, poolUsdcIn: Number(after.pool - before.pool) / 1e6, fillPrice: usdcSpent / bought };
}

