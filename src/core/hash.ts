// Canonical JSON, sha256 and a Merkle root over decision hashes.
// Pure: the only import is node:crypto.
import { createHash } from "node:crypto";

/** JSON with object keys sorted at every level, so equal values hash equally. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = sortKeys(x);
    }
    return out;
  }
  if (typeof v === "number" && !Number.isFinite(v)) return null;
  return v;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Merkle root of hex leaf hashes: sha256(left || right) over raw bytes, the last
 * node duplicated on odd levels. An empty set has the root sha256("").
 */
export function merkleRoot(leavesHex: string[]): string {
  if (leavesHex.length === 0) return sha256Hex("");
  let level: Buffer[] = leavesHex.map((h) => Buffer.from(h, "hex"));
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const l = level[i];
      const r = level[i + 1] ?? l;
      next.push(createHash("sha256").update(Buffer.concat([l, r])).digest());
    }
    level = next;
  }
  return level[0].toString("hex");
}

/** The sibling path for leaf i, so a single decision can be proven inside a committed root. */
export function merkleProof(leavesHex: string[], index: number): { sibling: string; right: boolean }[] {
  const proof: { sibling: string; right: boolean }[] = [];
  let level: Buffer[] = leavesHex.map((h) => Buffer.from(h, "hex"));
  let i = index;
  while (level.length > 1) {
    const isRight = i % 2 === 1;
    const sib = isRight ? level[i - 1] : level[i + 1] ?? level[i];
    proof.push({ sibling: sib.toString("hex"), right: !isRight });
    const next: Buffer[] = [];
    for (let j = 0; j < level.length; j += 2) {
      const l = level[j];
      const r = level[j + 1] ?? l;
      next.push(createHash("sha256").update(Buffer.concat([l, r])).digest());
    }
    level = next;
    i = Math.floor(i / 2);
  }
  return proof;
}

export function verifyMerkleProof(leafHex: string, proof: { sibling: string; right: boolean }[], rootHex: string): boolean {
  let h = Buffer.from(leafHex, "hex");
  for (const step of proof) {
    const s = Buffer.from(step.sibling, "hex");
    h = createHash("sha256").update(step.right ? Buffer.concat([h, s]) : Buffer.concat([s, h])).digest();
  }
  return h.toString("hex") === rootHex;
}
