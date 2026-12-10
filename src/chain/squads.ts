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
  createBurnCheckedInstruction,
  createInitializeMint2Instruction,
  createMintToCheckedInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { Connection } from "@solana/web3.js";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { MEMO_PROGRAM_ID, SQUADS_MAINNET_SHA256, SQUADS_PROGRAM_ID, localChain, squadsProgramBytes, type Chain, type SendResult } from "./chain.js";

const { Permissions } = multisig.types;

export interface TreasuryKeys {
  members: [Keypair, Keypair];
  createKey: Keypair;
  executor: Keypair;
  /** Stand-in market on networks without Jupiter: holds token inventory and sells at the CPMM price. */
  venue: Keypair;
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
  keys: TreasuryKeys;
}

export function deriveTreasury(keys: TreasuryKeys, tokenDecimals: number): Treasury {
  const [multisigPda] = multisig.getMultisigPda({ createKey: keys.createKey.publicKey });
  const [vaultPda] = multisig.getVaultPda({ multisigPda, index: 0 });
  const [spendingLimitPda] = multisig.getSpendingLimitPda({ multisigPda, createKey: keys.limitCreateKey.publicKey });
  return { multisigPda, vaultPda, spendingLimitPda, usdcMint: keys.usdcMint.publicKey, tokenMint: keys.tokenMint.publicKey, usdcDecimals: 6, tokenDecimals, keys };
}

export const memoIx = (text: string, signer: PublicKey): TransactionInstruction =>
  new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [{ pubkey: signer, isSigner: true, isWritable: false }], data: Buffer.from(text, "utf8") });

const ata = (mint: PublicKey, owner: PublicKey) => getAssociatedTokenAddressSync(mint, owner, true);

function must(r: SendResult, what: string): SendResult {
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
export async function localSquadsChain(log: (s: string) => void = () => {}): Promise<{ chain: Chain; program: { sha256: string; pinned: boolean; source: string } }> {
  const so = await squadsProgramBytes("data/cache/squads_v4_mainnet.so", "https://api.mainnet-beta.solana.com");
  if (!so.pinned) log(`warning: Squads program bytes sha256 ${so.sha256} differ from the pinned mainnet build ${SQUADS_MAINNET_SHA256} (upgraded since 11 Dec 2026?)`);
  const chain = await localChain(so.bytes);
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

async function createMint(chain: Chain, payer: Keypair, mint: Keypair, decimals: number, authority: PublicKey) {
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

export interface SetupResult {
  treasury: Treasury;
  signatures: { label: string; signature: string }[];
}

/**
 * Creates mock USDC and a mock buyback token, the multisig, funds the vault, gives the venue
 * inventory, and adds the spending limit through a config transaction with the mandate memo.
 */
export async function setupTreasury(
  chain: Chain,
  payer: Keypair,
  keys: TreasuryKeys,
  p: { hardCapUsd: number; vaultFundingUsd: number; venueInventoryTokens: number; tokenDecimals: number; mandateHash: string },
): Promise<SetupResult> {
  const t = deriveTreasury(keys, p.tokenDecimals);
  const sigs: { label: string; signature: string }[] = [];
  const [m1, m2] = keys.members;
  for (const k of [m1, m2, keys.executor, keys.venue]) await chain.fund(k.publicKey, 50_000_000);

  await createMint(chain, payer, keys.usdcMint, 6, payer.publicKey);
  await createMint(chain, payer, keys.tokenMint, p.tokenDecimals, payer.publicKey);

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
  sigs.push({ label: "multisig created", signature: must(create, "multisigCreateV2").signature });

  // Fund the vault with mock USDC, and the venue with token inventory and a USDC account.
  const fund = await chain.send(
    [
      createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, ata(t.usdcMint, t.vaultPda), t.vaultPda, t.usdcMint),
      createMintToCheckedInstruction(t.usdcMint, ata(t.usdcMint, t.vaultPda), payer.publicKey, BigInt(Math.round(p.vaultFundingUsd * 1e6)), 6),
      createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, ata(t.tokenMint, keys.venue.publicKey), keys.venue.publicKey, t.tokenMint),
      createMintToCheckedInstruction(t.tokenMint, ata(t.tokenMint, keys.venue.publicKey), payer.publicKey, BigInt(Math.round(p.venueInventoryTokens * 10 ** p.tokenDecimals)), p.tokenDecimals),
      createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, ata(t.usdcMint, keys.venue.publicKey), keys.venue.publicKey, t.usdcMint),
    ],
    [payer],
  );
  sigs.push({ label: "vault funded", signature: must(fund, "fund vault").signature });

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
        // The venue, not the executor: a stolen executor key cannot pay itself or anyone else.
        destinations: [keys.venue.publicKey],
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
    destination: t.keys.venue.publicKey,
    memo,
  });
}

export interface SliceExecution {
  result: SendResult;
  usdcSpent: number;
  tokensReceived: number;
  tokensBurned: number;
  fillPrice: number;
  memo: string;
}

/**
 * One atomic slice: spend from the cap -> pay the venue -> receive tokens -> burn them -> memo.
 * If any step fails, nothing moves. Spent and received amounts are read back from token balances.
 */
export async function executeSlice(chain: Chain, t: Treasury, sizeUsd: number, tokensOut: number, memo: string): Promise<SliceExecution> {
  const ex = t.keys.executor;
  const venue = t.keys.venue;
  const exTok = ata(t.tokenMint, ex.publicKey);
  const vUsdc = ata(t.usdcMint, venue.publicKey);
  const vTok = ata(t.tokenMint, venue.publicKey);
  const tokAtomic = BigInt(Math.floor(tokensOut * 10 ** t.tokenDecimals));
  const before = { exTok: await tokenBalance(chain, exTok), vault: await tokenBalance(chain, ata(t.usdcMint, t.vaultPda)) };
  // Burn the residual too, so nothing bought ever rests in the hot wallet.
  const burnAmount = before.exTok + tokAtomic;
  const result = await chain.send(
    [
      createAssociatedTokenAccountIdempotentInstruction(ex.publicKey, exTok, ex.publicKey, t.tokenMint),
      createAssociatedTokenAccountIdempotentInstruction(ex.publicKey, vUsdc, venue.publicKey, t.usdcMint),
      // USDC goes from the vault straight to the venue; the executor never holds it.
      spendIx(t, sizeUsd, memo.slice(0, 64)),
      createTransferCheckedInstruction(vTok, t.tokenMint, exTok, venue.publicKey, tokAtomic, t.tokenDecimals),
      createBurnCheckedInstruction(exTok, t.tokenMint, ex.publicKey, burnAmount, t.tokenDecimals),
      memoIx(memo, ex.publicKey),
    ],
    [ex, venue],
  );
  if (!result.ok) return { result, usdcSpent: 0, tokensReceived: 0, tokensBurned: 0, fillPrice: NaN, memo };
  const after = { exTok: await tokenBalance(chain, exTok), vault: await tokenBalance(chain, ata(t.usdcMint, t.vaultPda)) };
  const usdcSpent = Number(before.vault - after.vault) / 1e6;
  const tokensBurned = Number(burnAmount) / 10 ** t.tokenDecimals;
  const tokensReceived = Number(tokAtomic) / 10 ** t.tokenDecimals;
  if (after.exTok !== 0n) throw new Error("executor still holds tokens after the burn");
  return { result, usdcSpent, tokensReceived, tokensBurned, fillPrice: usdcSpent / tokensReceived, memo };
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

export async function killSwitch(chain: Chain, t: Treasury): Promise<{ label: string; signature: string }[]> {
  return configChange(chain, t, [{ __kind: "RemoveSpendingLimit", spendingLimit: t.spendingLimitPda }], "harbor:kill");
}

export async function memoTx(chain: Chain, signer: Keypair, text: string): Promise<SendResult> {
  return chain.send([memoIx(text, signer.publicKey)], [signer]);
}

export function errorName(r: SendResult): string {
  const line = r.logs.find((l) => /Error Code: \w+/.test(l));
  if (line) return line.match(/Error Code: (\w+)/)![1];
  return r.error ?? "unknown";
}
