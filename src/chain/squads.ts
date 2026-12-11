// Harbor's onchain controls on Squads v4:
//   - an autonomous 2-of-2 multisig whose vault holds the buyback budget (mock USDC off mainnet),
//   - a spending limit, added by a config transaction both members approve, that lets ONE executor key
//     move at most H per day, and only to the venue (never to itself); the config tx memo carries the mandate hash,
//   - an atomic slice: spendingLimitUse -> swap -> burnChecked -> memo, in one transaction,
//   - the kill switch: RemoveSpendingLimit, after which the desk halts.
import * as multisig from "@sqds/multisig";
import { Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import {
  AccountLayout,
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToCheckedInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { Connection } from "@solana/web3.js";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { MEMO_PROGRAM_ID, SQUADS_MAINNET_SHA256, SQUADS_PROGRAM_ID, localChain, squadsProgramBytes, type Chain, type SendResult } from "./chain.js";
import { VENUE_PROGRAM_ID, decodePool, initializeIx, poolAta, poolPda, quoteBurn, swapAndBurnIx, venueBytes } from "./venue.js";

const { Permissions } = multisig.types;

export interface TreasuryKeys {
  members: [Keypair, Keypair];
  createKey: Keypair;
  executor: Keypair;
  usdcMint: Keypair;
  tokenMint: Keypair;
  limitCreateKey: Keypair;
}

export interface Treasury {
  multisigPda: PublicKey;
  vaultPda: PublicKey;
  spendingLimitPda: PublicKey;
  usdcMint: PublicKey;
  tokenMint: PublicKey;
  usdcDecimals: number;
  tokenDecimals: number;
  /** The venue program's pool PDA: the spending limit's only destination. */
  venuePool: PublicKey;
  keys: TreasuryKeys;
}

export function deriveTreasury(keys: TreasuryKeys, tokenDecimals: number): Treasury {
  const [multisigPda] = multisig.getMultisigPda({ createKey: keys.createKey.publicKey });
  const [vaultPda] = multisig.getVaultPda({ multisigPda, index: 0 });
  const [spendingLimitPda] = multisig.getSpendingLimitPda({ multisigPda, createKey: keys.limitCreateKey.publicKey });
  const venuePool = poolPda(keys.usdcMint.publicKey, keys.tokenMint.publicKey);
  return { multisigPda, vaultPda, spendingLimitPda, usdcMint: keys.usdcMint.publicKey, tokenMint: keys.tokenMint.publicKey, usdcDecimals: 6, tokenDecimals, venuePool, keys };
}

export const memoIx = (text: string, signer: PublicKey): TransactionInstruction =>
  new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [{ pubkey: signer, isSigner: true, isWritable: false }], data: Buffer.from(text, "utf8") });

const ata = (mint: PublicKey, owner: PublicKey) => getAssociatedTokenAddressSync(mint, owner, true);

export function must(r: SendResult, what: string): SendResult {
  if (!r.ok) throw new Error(`${what} failed: ${r.error}\n${r.logs.slice(-8).join("\n")}`);
  return r;
}

/** Copies Squads' ProgramConfig account (fee + treasury) from a public cluster into a local chain. */
export async function ensureProgramConfig(chain: Chain, source: { data: Buffer; lamports: number } | null): Promise<void> {
  const [pc] = multisig.getProgramConfigPda({});
  if (await chain.accountData(pc)) return;
  if (!source || !chain.setAccount) throw new Error("Squads ProgramConfig missing on this chain");
  await chain.setAccount(pc, source.data, SQUADS_PROGRAM_ID, source.lamports);
}

/**
 * A LiteSVM chain running the mainnet Squads v4 program bytes (fetched once, cached, checked against
 * the pinned sha256), with the ProgramConfig account copied from devnet (multisig creation fee 0).
 */
export async function localSquadsChain(
  log: (s: string) => void = () => {},
  extra: { programId: PublicKey; bytes: Buffer }[] = [],
): Promise<{ chain: Chain; program: { sha256: string; pinned: boolean; source: string } }> {
  const so = await squadsProgramBytes("data/cache/squads_v4_mainnet.so", "https://api.mainnet-beta.solana.com");
  if (!so.pinned) log(`warning: Squads program bytes sha256 ${so.sha256} differ from the pinned mainnet build ${SQUADS_MAINNET_SHA256} (upgraded since 11 Dec 2026?)`);
  const chain = await localChain(so.bytes, [{ programId: VENUE_PROGRAM_ID, bytes: venueBytes() }, ...extra]);
  const PC = "data/cache/squads_program_config.json";
  let src: { data: Buffer; lamports: number } | null = null;
  if (existsSync(PC)) {
    const j = JSON.parse(readFileSync(PC, "utf8"));
    src = { data: Buffer.from(j.data, "base64"), lamports: j.lamports };
  } else {
    const [pc] = multisig.getProgramConfigPda({});
    const info = await new Connection("https://api.devnet.solana.com", "confirmed").getAccountInfo(pc);
    if (info) {
      src = { data: Buffer.from(info.data), lamports: info.lamports };
      mkdirSync("data/cache", { recursive: true });
      writeFileSync(PC, JSON.stringify({ data: src.data.toString("base64"), lamports: src.lamports }));
    }
  }
  await ensureProgramConfig(chain, src);
  return { chain, program: { sha256: so.sha256, pinned: so.pinned, source: so.source } };
}

export async function tokenBalance(chain: Chain, account: PublicKey): Promise<bigint> {
  const d = await chain.accountData(account);
  if (!d) return 0n;
  return AccountLayout.decode(d).amount;
}

export async function createMint(chain: Chain, payer: Keypair, mint: Keypair, decimals: number, authority: PublicKey) {
  const lamports = await chain.rentExempt(MINT_SIZE);
  must(
    await chain.send(
      [
        SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: mint.publicKey, lamports, space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
        createInitializeMint2Instruction(mint.publicKey, decimals, authority, null),
      ],
      [payer, mint],
    ),
    "create mint",
  );
}

/** An autonomous 2-of-2 Squads multisig (no config authority: every change needs both members). */
export async function createMultisig(chain: Chain, payer: Keypair, t: Treasury): Promise<{ label: string; signature: string }> {
  const keys = t.keys;
  const [m1, m2] = keys.members;
  const [pc] = multisig.getProgramConfigPda({});
  const pcData = await chain.accountData(pc);
  if (!pcData) throw new Error("Squads ProgramConfig not found");
  const [programConfig] = multisig.accounts.ProgramConfig.deserialize(pcData);

  const create = await chain.send(
    [
      multisig.instructions.multisigCreateV2({
        treasury: programConfig.treasury,
        creator: payer.publicKey,
        multisigPda: t.multisigPda,
        configAuthority: null, // autonomous: every config change needs the members' approval
        threshold: 2,
        members: [
          { key: m1.publicKey, permissions: Permissions.all() },
          { key: m2.publicKey, permissions: Permissions.all() },
        ],
        timeLock: 0,
        createKey: keys.createKey.publicKey,
        rentCollector: null,
        memo: "harbor:treasury",
      }),
    ],
    [payer, keys.createKey],
  );
  return { label: "multisig created", signature: must(create, "multisigCreateV2").signature };
}

export interface SetupResult {
  treasury: Treasury;
  signatures: { label: string; signature: string }[];
}

/**
 * Creates mock USDC and a mock buyback token, the multisig, funds the vault, creates the venue pool
 * (fixed starting reserves, token inventory), and adds the spending limit through a config transaction
 * with the mandate memo.
 */
export async function setupTreasury(
  chain: Chain,
  payer: Keypair,
  keys: TreasuryKeys,
  p: {
    hardCapUsd: number;
    vaultFundingUsd: number;
    venueInventoryTokens: number;
    /** The pool's starting reserves: in USDC and in tokens (e.g. the live pool's, from CoinGecko). */
    venueReserves: { usdc: number; tokens: number };
    feeBps: number;
    tokenDecimals: number;
    mandateHash: string;
  },
): Promise<SetupResult> {
  const t = deriveTreasury(keys, p.tokenDecimals);
  const sigs: { label: string; signature: string }[] = [];
  const [m1, m2] = keys.members;
  for (const k of [m1, m2, keys.executor]) await chain.fund(k.publicKey, 50_000_000);

  await createMint(chain, payer, keys.usdcMint, 6, payer.publicKey);
  await createMint(chain, payer, keys.tokenMint, p.tokenDecimals, payer.publicKey);

  sigs.push(await createMultisig(chain, payer, t));

  // Fund the vault with mock USDC.
  const fund = await chain.send(
    [
      createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, ata(t.usdcMint, t.vaultPda), t.vaultPda, t.usdcMint),
      createMintToCheckedInstruction(t.usdcMint, ata(t.usdcMint, t.vaultPda), payer.publicKey, BigInt(Math.round(p.vaultFundingUsd * 1e6)), 6),
    ],
    [payer],
  );
  sigs.push({ label: "vault funded", signature: must(fund, "fund vault").signature });

  // The venue pool: fixed reserves, its two token accounts, and token inventory. It has no withdraw and no admin.
  const pool = await chain.send(
    [
      initializeIx(payer.publicKey, t.usdcMint, t.tokenMint, BigInt(Math.round(p.venueReserves.usdc * 1e6)), BigInt(Math.round(p.venueReserves.tokens * 10 ** p.tokenDecimals)), p.feeBps),
      createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, poolAta(t.usdcMint, t.venuePool), t.venuePool, t.usdcMint),
      createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, poolAta(t.tokenMint, t.venuePool), t.venuePool, t.tokenMint),
      createMintToCheckedInstruction(t.tokenMint, poolAta(t.tokenMint, t.venuePool), payer.publicKey, BigInt(Math.round(p.venueInventoryTokens * 10 ** p.tokenDecimals)), p.tokenDecimals),
    ],
    [payer],
  );
  sigs.push({ label: "venue pool created", signature: must(pool, "venue pool").signature });

  const add = await configChange(
    chain,
    t,
    [
      {
        __kind: "AddSpendingLimit",
        createKey: keys.limitCreateKey.publicKey,
        vaultIndex: 0,
        mint: t.usdcMint,
        amount: Math.round(p.hardCapUsd * 1e6),
        period: multisig.types.Period.Day,
        members: [keys.executor.publicKey],
        // The venue pool, not the executor: a stolen executor key cannot pay itself or anyone else, and the
        // pool can only burn tokens for what it receives.
        destinations: [t.venuePool],
      },
    ],
    `harbor:mandate:${p.mandateHash}`,
  );
  sigs.push(...add);
  return { treasury: t, signatures: sigs };
}

/** create config tx -> proposal -> both members approve -> execute. */
export async function configChange(chain: Chain, t: Treasury, actions: multisig.types.ConfigAction[], memo: string): Promise<{ label: string; signature: string }[]> {
  const [m1, m2] = t.keys.members;
  const msData = await chain.accountData(t.multisigPda);
  if (!msData) throw new Error("multisig not found");
  const [ms] = multisig.accounts.Multisig.deserialize(msData);
  const transactionIndex = BigInt(ms.transactionIndex.toString()) + 1n;
  const propose = await chain.send(
    [
      multisig.instructions.configTransactionCreate({ multisigPda: t.multisigPda, transactionIndex, creator: m1.publicKey, actions, memo }),
      multisig.instructions.proposalCreate({ multisigPda: t.multisigPda, transactionIndex, creator: m1.publicKey }),
      multisig.instructions.proposalApprove({ multisigPda: t.multisigPda, transactionIndex, member: m1.publicKey }),
      multisig.instructions.proposalApprove({ multisigPda: t.multisigPda, transactionIndex, member: m2.publicKey }),
      // Squads keeps its memo in the instruction data; a Memo-program copy makes it readable on the explorer.
      memoIx(memo, m1.publicKey),
    ],
    [m1, m2],
  );
  must(propose, "config proposal");
  const limits = actions.flatMap((a) =>
    a.__kind === "AddSpendingLimit" ? [multisig.getSpendingLimitPda({ multisigPda: t.multisigPda, createKey: a.createKey })[0]] : a.__kind === "RemoveSpendingLimit" ? [a.spendingLimit] : [],
  );
  const exec = await chain.send(
    [multisig.instructions.configTransactionExecute({ multisigPda: t.multisigPda, transactionIndex, member: m1.publicKey, rentPayer: m1.publicKey, spendingLimits: limits })],
    [m1],
  );
  must(exec, "config execute");
  return [
    { label: `config #${transactionIndex} proposed and approved 2/2 (${memo})`, signature: propose.signature },
    { label: `config #${transactionIndex} executed`, signature: exec.signature },
  ];
}

export interface LimitState {
  exists: boolean;
  amount: number;
  remaining: number;
  lastReset: number;
  members: string[];
  destinations: string[];
  mint: string;
}

/** Reads the spending limit. `remaining` is what the program will allow right now (it resets after a full day). */
export async function readSpendingLimit(chain: Chain, t: Treasury): Promise<LimitState> {
  const d = await chain.accountData(t.spendingLimitPda);
  if (!d) return { exists: false, amount: 0, remaining: 0, lastReset: 0, members: [], destinations: [], mint: "" };
  const [sl] = multisig.accounts.SpendingLimit.deserialize(d);
  const amount = Number(sl.amount.toString()) / 1e6;
  const lastReset = Number(sl.lastReset.toString());
  let remaining = Number(sl.remainingAmount.toString()) / 1e6;
  // Mirror spending_limit_use.rs: if a whole period has passed, the next use starts from `amount`.
  if ((await chain.now()) - lastReset > 86400) remaining = amount;
  return { exists: true, amount, remaining, lastReset, members: sl.members.map((m) => m.toBase58()), destinations: sl.destinations.map((m) => m.toBase58()), mint: sl.mint.toBase58() };
}

export function spendIx(t: Treasury, amountUsd: number, memo?: string): TransactionInstruction {
  return multisig.instructions.spendingLimitUse({
    multisigPda: t.multisigPda,
    member: t.keys.executor.publicKey,
    spendingLimit: t.spendingLimitPda,
    mint: t.usdcMint,
    vaultIndex: 0,
    amount: Math.round(amountUsd * 1e6),
    decimals: 6,
    destination: t.venuePool,
    memo,
  });
}

export interface SliceExecution {
  result: SendResult;
  usdcSpent: number;
  tokensBurned: number;
  fillPrice: number;
  memo: string;
}

/** What the venue pool will burn for `sizeUsd` right now, read from its onchain reserves. */
export async function venueQuote(chain: Chain, t: Treasury, sizeUsd: number): Promise<number> {
  const d = await chain.accountData(t.venuePool);
  if (!d) throw new Error("venue pool not found");
  return Number(quoteBurn(decodePool(d), BigInt(Math.round(sizeUsd * 1e6)))) / 10 ** t.tokenDecimals;
}

/**
 * One atomic slice: spend from the cap into the venue pool -> the pool burns tokens at its CPMM price -> memo.
 * Only the executor signs. It never holds USDC or tokens, and if any step fails nothing moves.
 * `minTokensBurned` is the slippage floor; spent and burned amounts are read back from token balances.
 */
export async function executeSlice(chain: Chain, t: Treasury, sizeUsd: number, minTokensBurned: number, memo: string): Promise<SliceExecution> {
  const ex = t.keys.executor;
  const poolTok = poolAta(t.tokenMint, t.venuePool);
  const vaultUsdc = ata(t.usdcMint, t.vaultPda);
  const before = { pool: await tokenBalance(chain, poolTok), vault: await tokenBalance(chain, vaultUsdc) };
  const minOut = BigInt(Math.max(0, Math.floor(minTokensBurned * 10 ** t.tokenDecimals)));
  const result = await chain.send([spendIx(t, sizeUsd, memo.slice(0, 64)), swapAndBurnIx(t.usdcMint, t.tokenMint, minOut), memoIx(memo, ex.publicKey)], [ex]);
  if (!result.ok) return { result, usdcSpent: 0, tokensBurned: 0, fillPrice: NaN, memo };
  const after = { pool: await tokenBalance(chain, poolTok), vault: await tokenBalance(chain, vaultUsdc) };
  const usdcSpent = Number(before.vault - after.vault) / 1e6;
  const tokensBurned = Number(before.pool - after.pool) / 10 ** t.tokenDecimals;
  return { result, usdcSpent, tokensBurned, fillPrice: usdcSpent / tokensBurned, memo };
}

/** A compromised desk tries to move more than the cap. The Squads program must reject it. */
export async function rogueProbe(chain: Chain, t: Treasury, amountUsd: number): Promise<SendResult> {
  const ex = t.keys.executor;
  return chain.send(
    [createAssociatedTokenAccountIdempotentInstruction(ex.publicKey, ata(t.usdcMint, ex.publicKey), ex.publicKey, t.usdcMint), spendIx(t, amountUsd, "harbor:rogue-probe")],
    [ex],
    { skipPreflight: true },
  );
}

/** Also rejected: sending capped funds anywhere but the venue, including to the executor itself. */
export async function wrongDestinationProbe(chain: Chain, t: Treasury, attacker: PublicKey): Promise<SendResult> {
  const ex = t.keys.executor;
  const ix = multisig.instructions.spendingLimitUse({
    multisigPda: t.multisigPda,
    member: ex.publicKey,
    spendingLimit: t.spendingLimitPda,
    mint: t.usdcMint,
    vaultIndex: 0,
    amount: 1_000_000,
    decimals: 6,
    destination: attacker,
  });
  return chain.send([createAssociatedTokenAccountIdempotentInstruction(ex.publicKey, ata(t.usdcMint, attacker), attacker, t.usdcMint), ix], [ex], { skipPreflight: true });
}

/** A stolen executor key tries to take the USDC the pool received. Only the pool PDA could sign that; the token program refuses. */
export async function venueDrainProbe(chain: Chain, t: Treasury): Promise<SendResult> {
  const ex = t.keys.executor;
  const mine = ata(t.usdcMint, ex.publicKey);
  return chain.send(
    [
      createAssociatedTokenAccountIdempotentInstruction(ex.publicKey, mine, ex.publicKey, t.usdcMint),
      createTransferCheckedInstruction(poolAta(t.usdcMint, t.venuePool), t.usdcMint, mine, ex.publicKey, 1_000_000n, 6),
    ],
    [ex],
    { skipPreflight: true },
  );
}

export async function killSwitch(chain: Chain, t: Treasury): Promise<{ label: string; signature: string }[]> {
  return configChange(chain, t, [{ __kind: "RemoveSpendingLimit", spendingLimit: t.spendingLimitPda }], "harbor:kill");
}

export async function memoTx(chain: Chain, signer: Keypair, text: string): Promise<SendResult> {
  return chain.send([memoIx(text, signer.publicKey)], [signer]);
}

export function errorName(r: SendResult): string {
  const line = r.logs.find((l) => /Error Code: \w+/.test(l));
  if (line) return line.match(/Error Code: (\w+)/)![1];
  const tok = r.logs.find((l) => /Program log: Error: /.test(l));
  if (tok) return tok.replace(/.*Program log: Error: /, "").trim();
  return r.error ?? "unknown";
}
