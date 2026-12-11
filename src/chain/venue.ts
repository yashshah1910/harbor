// Client for Harbor's venue program (programs/harbor-venue): a constant-product pool owned by a PDA that
// burns what it sells. The Squads spending limit's only destination is this pool, so USDC leaves the
// vault into a program that can only burn tokens for it. Nobody, the desk included, can withdraw from it.
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

export const VENUE_PROGRAM_ID = new PublicKey("2LMJr8o1emaPfXJXXPRAAJ4bNre79MHThFrUaZ5jySff");
/** The committed build (sbpf v0), so the local chain and tests need no Rust toolchain. */
export const VENUE_SO_PATH = "programs/harbor-venue/harbor_venue.so";

const disc = (name: string) => createHash("sha256").update(name).digest().subarray(0, 8);
const u64 = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};
const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};

export function venueBytes(): Buffer {
  if (!existsSync(VENUE_SO_PATH)) throw new Error(`${VENUE_SO_PATH} missing: build it with cargo-build-sbf --arch v0 in programs/harbor-venue`);
  return readFileSync(VENUE_SO_PATH);
}

export function poolPda(usdcMint: PublicKey, tokenMint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("pool"), usdcMint.toBuffer(), tokenMint.toBuffer()], VENUE_PROGRAM_ID)[0];
}

export const poolAta = (mint: PublicKey, pool: PublicKey) => getAssociatedTokenAddressSync(mint, pool, true);

/** Creates the pool with fixed starting reserves (atomic units) and fee. Nothing about it can change later. */
export function initializeIx(payer: PublicKey, usdcMint: PublicKey, tokenMint: PublicKey, reserveUsdc: bigint, reserveToken: bigint, feeBps: number): TransactionInstruction {
  return new TransactionInstruction({
    programId: VENUE_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: poolPda(usdcMint, tokenMint), isSigner: false, isWritable: true },
      { pubkey: usdcMint, isSigner: false, isWritable: false },
      { pubkey: tokenMint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([disc("global:initialize"), u64(reserveUsdc), u64(reserveToken), u16(feeBps)]),
  });
}

/** Prices the USDC that arrived since the last call and burns that many tokens from the pool's inventory. */
export function swapAndBurnIx(usdcMint: PublicKey, tokenMint: PublicKey, minOut: bigint): TransactionInstruction {
  const pool = poolPda(usdcMint, tokenMint);
  return new TransactionInstruction({
    programId: VENUE_PROGRAM_ID,
    keys: [
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: poolAta(usdcMint, pool), isSigner: false, isWritable: false },
      { pubkey: poolAta(tokenMint, pool), isSigner: false, isWritable: true },
      { pubkey: tokenMint, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([disc("global:swap_and_burn"), u64(minOut)]),
  });
}

export interface PoolState {
  usdcMint: string;
  tokenMint: string;
  reserveUsdc: bigint;
  reserveToken: bigint;
  feeBps: number;
  usdcSeen: bigint;
  totalUsdcIn: bigint;
  totalBurned: bigint;
}

export function decodePool(d: Buffer): PoolState {
  if (!d.subarray(0, 8).equals(disc("account:Pool"))) throw new Error("not a venue Pool account");
  let o = 8;
  const pk = () => ((o += 32), new PublicKey(d.subarray(o - 32, o)).toBase58());
  const r64 = () => ((o += 8), d.readBigUInt64LE(o - 8));
  const usdcMint = pk();
  const tokenMint = pk();
  const reserveUsdc = r64();
  const reserveToken = r64();
  const feeBps = d.readUInt16LE(o);
  o += 2;
  return { usdcMint, tokenMint, reserveUsdc, reserveToken, feeBps, usdcSeen: r64(), totalUsdcIn: r64(), totalBurned: r64() };
}

/** What swap_and_burn will burn for `amountIn` atomic USDC, mirroring the program's integer math. */
export function quoteBurn(p: Pick<PoolState, "reserveUsdc" | "reserveToken" | "feeBps">, amountIn: bigint): bigint {
  const inAfterFee = (amountIn * BigInt(10_000 - p.feeBps)) / 10_000n;
  return (p.reserveToken * inAfterFee) / (p.reserveUsdc + inAfterFee);
}

