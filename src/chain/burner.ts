// Client for Harbor's burner program (programs/harbor-burner): the mainnet shape of the venue. The Squads
// spending limit pays USDC to the burner's PDA; `swap_and_burn` swaps it through one pinned Meteora DAMM v2
// pool by CPI and burns every token it gets back, with a floor of `min_out`.
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

export const BURNER_PROGRAM_ID = new PublicKey("HkgMWJrWGePRBj5Jb4NJHSVDYErpMeinA6ubwsdYstNs");
export const BURNER_SO_PATH = "programs/harbor-burner/harbor_burner.so";
export const DAMM_V2 = new PublicKey("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG");
export const DAMM_POOL_AUTHORITY = new PublicKey("HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC");
export const DAMM_EVENT_AUTHORITY = PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], DAMM_V2)[0];

const disc = (name: string) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);

export function burnerBytes(): Buffer {
  if (!existsSync(BURNER_SO_PATH)) throw new Error(`${BURNER_SO_PATH} missing: build it with cargo-build-sbf --arch v3 in programs/harbor-burner`);
  return readFileSync(BURNER_SO_PATH);
}

/** The DAMM v2 pool fields the burner needs (offsets from DAMM v2's published IDL; the account is 1,112 bytes). */
export interface DammPool {
  tokenAMint: PublicKey;
  tokenBMint: PublicKey;
  tokenAVault: PublicKey;
  tokenBVault: PublicKey;
  /** sqrt(price of A in B), Q64.64, atomic units. */
  sqrtPriceX64: bigint;
  /** The base fee's cliff numerator over 1e9 (10,000,000 = 1%). */
  baseFeeNumerator: bigint;
}
export function decodeDammPool(d: Buffer): DammPool {
  if (d.length !== 1112) throw new Error(`not a DAMM v2 pool (${d.length} bytes)`);
  const pk = (o: number) => new PublicKey(d.subarray(o, o + 32));
  const sqrtPriceX64 = d.readBigUInt64LE(456) | (d.readBigUInt64LE(464) << 64n);
  return { tokenAMint: pk(168), tokenBMint: pk(200), tokenAVault: pk(232), tokenBVault: pk(264), sqrtPriceX64, baseFeeNumerator: d.readBigUInt64LE(8) };
}

/** The pool's spot price of `tokenMint` in USDC (both 6 decimals or given), from its sqrt price. */
export function dammSpotUsdc(p: DammPool, usdcMint: PublicKey, decA: number, decB: number): number {
  const s = Number(p.sqrtPriceX64) / 2 ** 64;
  const bPerA = s * s * 10 ** (decA - decB);
  return p.tokenAMint.equals(usdcMint) ? 1 / bPerA : bPerA;
}

export function burnerPda(usdcMint: PublicKey, tokenMint: PublicKey, pool: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("burner"), usdcMint.toBuffer(), tokenMint.toBuffer(), pool.toBuffer()], BURNER_PROGRAM_ID)[0];
}

export interface BurnerCfg {
  usdcMint: PublicKey;
  tokenMint: PublicKey;
  pool: PublicKey;
  usdcTokenProgram?: PublicKey;
  tokenProgram?: PublicKey;
}
const progs = (c: BurnerCfg) => ({ usdcProg: c.usdcTokenProgram ?? TOKEN_PROGRAM_ID, tokProg: c.tokenProgram ?? TOKEN_PROGRAM_ID });
export const burnerAtas = (c: BurnerCfg) => {
  const b = burnerPda(c.usdcMint, c.tokenMint, c.pool);
  const { usdcProg, tokProg } = progs(c);
  return { burner: b, usdc: getAssociatedTokenAddressSync(c.usdcMint, b, true, usdcProg), token: getAssociatedTokenAddressSync(c.tokenMint, b, true, tokProg) };
};

export function burnerInitIx(payer: PublicKey, c: BurnerCfg): TransactionInstruction {
  const { burner, usdc, token } = burnerAtas(c);
  const { usdcProg, tokProg } = progs(c);
  return new TransactionInstruction({
    programId: BURNER_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: c.usdcMint, isSigner: false, isWritable: false },
      { pubkey: c.tokenMint, isSigner: false, isWritable: false },
      { pubkey: c.pool, isSigner: false, isWritable: false },
      { pubkey: burner, isSigner: false, isWritable: true },
      { pubkey: usdc, isSigner: false, isWritable: true },
      { pubkey: token, isSigner: false, isWritable: true },
      { pubkey: usdcProg, isSigner: false, isWritable: false },
      { pubkey: tokProg, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: disc("initialize"),
  });
}

/** `over` lets tests substitute accounts (another pool, a referral account) to show the program refuses them. */
export function burnerSwapIx(c: BurnerCfg, pool: DammPool, minOut: bigint, over: Partial<Record<"pool" | "tokenAVault" | "eventAuthority", PublicKey>> = {}): TransactionInstruction {
  const { burner, usdc, token } = burnerAtas(c);
  const { usdcProg, tokProg } = progs(c);
  const data = Buffer.alloc(16);
  disc("swap_and_burn").copy(data, 0);
  data.writeBigUInt64LE(minOut, 8);
  return new TransactionInstruction({
    programId: BURNER_PROGRAM_ID,
    keys: [
      { pubkey: burner, isSigner: false, isWritable: true },
      { pubkey: usdc, isSigner: false, isWritable: true },
      { pubkey: token, isSigner: false, isWritable: true },
      { pubkey: c.tokenMint, isSigner: false, isWritable: true },
      { pubkey: over.pool ?? c.pool, isSigner: false, isWritable: true },
      { pubkey: over.tokenAVault ?? pool.tokenAVault, isSigner: false, isWritable: true },
      { pubkey: pool.tokenBVault, isSigner: false, isWritable: true },
      { pubkey: pool.tokenAMint, isSigner: false, isWritable: false },
      { pubkey: pool.tokenBMint, isSigner: false, isWritable: false },
      { pubkey: DAMM_POOL_AUTHORITY, isSigner: false, isWritable: false },
      { pubkey: over.eventAuthority ?? DAMM_EVENT_AUTHORITY, isSigner: false, isWritable: false },
      { pubkey: DAMM_V2, isSigner: false, isWritable: false },
      { pubkey: usdcProg, isSigner: false, isWritable: false },
      { pubkey: tokProg, isSigner: false, isWritable: false },
    ],
    data,
  });
}
