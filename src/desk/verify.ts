// Re-derives a desk ledger from its stored CoinGecko inputs (parsed responses plus each raw response's sha256). Used by `npm run verify` and the tests.
// See src/cli/verify.ts for what is checked.
import { existsSync, readFileSync } from "node:fs";
import { applyQuote, decide, evidenceHash, nextState, slotOf, EMPTY_STATE, type DecisionInput, type DeskState } from "../core/decide.js";
import { rollLedger, type DayLedger } from "../core/sizing.js";
import { liquidityL } from "../core/impact.js";
import { canonicalJson, merkleRoot, sha256Hex } from "../core/hash.js";
import { mandateHash, type Mandate } from "../core/mandate.js";
import type { DeskStore } from "./store.js";
import { assembleView } from "./view.js";

export interface VerifyReport {
  total: number;
  ok: number;
  problems: string[];
  rootsOk: number;
  rootsChecked: number;
  counts: Record<string, number>;
  spentUsd: number;
  burned: number;
  memos: number;
  openHour: { hour: string; uncovered: number } | null;
  /** Consecutive cap readings checked against each other (0 when the treasury's lastReset is unknown). */
  capChecks: number;
  /** Slots between the first and last decision with no decision recorded (desk down, or a tick ran long). */
  missingSlots: string[];
  /** In a run that memos its decisions: the ones with no memo (a memo send failed, or one was left out). */
  unmemoed: string[];
}

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

/**
 * `limitLastReset`: the spending limit's lastReset when the treasury was created (treasury.json). Squads resets the
 * limit in whole periods from it, so inside one period each cap reading must be the previous one less the previous
 * fill: a doctored reading, or a spend outside the ledger, breaks the chain.
 */
export function verifyStore(m: Mandate, store: DeskStore, opts: { limitLastReset?: number } = {}): VerifyReport {
  const recs = store.records().sort((a, b) => a.t - b.t);
  // The context the desk should have carried into each decision, rebuilt from the decisions before it.
  let ledger: DayLedger | null = null;
  let state: DeskState = EMPTY_STATE;
  const seenL: { t: number; L: number }[] = [];
  let ok = 0;
  const problems: string[] = [];
  let capChecks = 0;
  let prev: (typeof recs)[number] | null = null;
  // Squads resets only once strictly more than a period has passed, so [lastReset, lastReset + 1 day] is period 0.
  const period = (t: number) => Math.max(0, Math.ceil((t - opts.limitLastReset!) / 86400) - 1);
  for (const r of recs) {
    if (opts.limitLastReset != null && prev && r.ctx && prev.ctx && r.ctx.onchain.exists && prev.ctx.onchain.exists) {
      const expected = prev.ctx.onchain.remainingUsd - (prev.fill?.spentUsd ?? 0);
      if (period(r.t) === period(prev.t)) {
        capChecks++;
        if (Math.abs(r.ctx.onchain.remainingUsd - expected) > 1e-6)
          problems.push(`${r.sliceId}: cap reading ${r.ctx.onchain.remainingUsd} ≠ ${expected} (the previous reading less the previous fill, same Squads period)`);
      }
    }
    prev = r;
    const raw = store.raw(r.sliceId);
    const fail = (s: string) => problems.push(`${r.sliceId}: ${s}`);
    if (!raw) {
      fail("raw evidence missing");
      continue;
    }
    if (sha256Hex(canonicalJson(raw)) !== r.rawHash) {
      fail("raw evidence file does not match its recorded hash");
      continue;
    }
    if (!r.ctx) {
      fail("record has no decision context (older format)");
      continue;
    }
    const { day, k } = slotOf(r.t, m.slotMinutes);
    const expLedger = rollLedger(m, ledger, day, k);
    if (!same(expLedger, r.ctx.ledger)) fail(`day ledger ${canonicalJson(r.ctx.ledger)} ≠ re-derived ${canonicalJson(expLedger)}`);
    if (!same(state, r.ctx.state)) fail("cooldown/pause state does not follow from the earlier decisions");
    for (const s of raw.prevL)
      if (!seenL.some((x) => x.t === s.t && Math.abs(x.L - s.L) <= 1e-9 * Math.max(1, x.L)))
        fail(`liquidity snapshot at ${s.t} did not come from an earlier recorded decision`);
    if (!(r.ctx.onchain.remainingUsd <= m.hardCapUsd + 1e-9)) fail(`onchain remaining ${r.ctx.onchain.remainingUsd} above the cap ${m.hardCapUsd}`);

    const { view, market } = assembleView(raw, m);
    const input: DecisionInput = { mandate: m, t: r.t, view, market, ...r.ctx };
    let d = decide(input);
    if (r.quote) d = applyQuote(d, m, market.yEff, view.price, Number(r.quote.outAmount) / 10 ** m.token.decimals, r.quote.route);
    const recorded = r.decision;
    if (d.action !== recorded.action) fail(`action ${d.action} ≠ recorded ${recorded.action}`);
    if ((d.sizing?.size ?? 0) !== (recorded.sizing?.size ?? 0)) fail(`size ${d.sizing?.size} ≠ recorded ${recorded.sizing?.size}`);
    // The ledger's action is the decided one, except a BUY whose transaction failed, booked as a SKIP with no fill.
    const failedBuy = recorded.action === "BUY" && r.action === "SKIP" && /^execution failed/.test(r.reason) && !r.fill;
    if (r.action !== recorded.action && !failedBuy) fail(`ledger action ${r.action} ≠ decided ${recorded.action}`);
    if (r.action === "BUY" && !r.fill) fail("a BUY with no fill");
    const memoAction = /\|a=([A-Z]+)\|/.exec(r.memo?.text ?? "")?.[1];
    if (memoAction && memoAction !== r.action) fail(`memo says ${memoAction}, ledger says ${r.action}`);
    if (r.fill) {
      if (recorded.action !== "BUY") fail(`a fill on a ${recorded.action} decision`);
      else if (Math.abs(r.fill.spentUsd - (recorded.sizing?.size ?? 0)) > 1e-6) fail(`fill spent ${r.fill.spentUsd} ≠ decided size ${recorded.sizing?.size}`);
      if (r.fill.spentUsd > r.ctx.onchain.remainingUsd + 1e-6) fail("fill larger than the onchain cap left");
    }
    if (evidenceHash(input, d, r.rawHash) !== r.evidenceHash) fail("evidence hash does not re-derive");
    if (r.memo && !r.memo.text.includes(r.evidenceHash)) fail("memo does not carry the evidence hash");
    // An onchain fill carries its memo in the same transaction, so a fill without one wasn't settled as recorded.
    if (r.fill && r.fill.mode !== "paper" && !r.memo) fail("an onchain fill with no memo");
    if (recorded.mandateHash !== mandateHash(m)) fail("recorded under a different mandate than the one being verified");

    // Carry the context forward exactly as the desk does.
    ledger = { ...expLedger, spent: expLedger.spent + (r.fill?.spentUsd ?? 0) };
    state = nextState(state, recorded);
    seenL.push({ t: raw.pool.prov.fetchedAt, L: liquidityL(raw.pool.x, raw.pool.y) });
    if (!problems.some((p) => p.startsWith(r.sliceId))) ok++;
  }

  // Hourly Merkle roots.
  let rootsOk = 0;
  let rootsChecked = 0;
  const rootsPath = `${store.dir}/roots.json`;
  // A missing roots file is not a pass: every closed hour below then counts as uncommitted.
  const roots: { hour: string; root: string; decisions: number }[] = existsSync(rootsPath) ? JSON.parse(readFileSync(rootsPath, "utf8")) : [];
  {
    for (const h of roots) {
      // A root covers the hour's first `decisions` records (a desk restarted mid-hour commits the hour again, longer).
      const hourRecs = recs.filter((r) => new Date(r.t * 1000).toISOString().slice(0, 13) === h.hour).map((r) => r.evidenceHash);
      const leaves = hourRecs.slice(0, h.decisions);
      rootsChecked++;
      if (leaves.length === h.decisions && merkleRoot(leaves) === h.root) rootsOk++;
      else problems.push(`hour ${h.hour}: Merkle root does not match the ledger`);
    }
    // Every closed hour (all but the ledger's last) must be covered in full by its longest root, so a record
    // slipped into an hour after its root was committed is caught.
    const hourOf = (r: { t: number }) => new Date(r.t * 1000).toISOString().slice(0, 13);
    const lastHour = recs.length ? hourOf(recs[recs.length - 1]) : null;
    const covered = new Map<string, number>();
    for (const h of roots) covered.set(h.hour, Math.max(covered.get(h.hour) ?? 0, h.decisions));
    const counts = new Map<string, number>();
    for (const r of recs) counts.set(hourOf(r), (counts.get(hourOf(r)) ?? 0) + 1);
    for (const [hour, n] of counts) {
      if (hour === lastHour) continue;
      const c = covered.get(hour) ?? 0;
      if (c < n) problems.push(`hour ${hour}: ${n - c} decision(s) not covered by any committed root`);
    }
  }
  return {
    total: recs.length,
    ok,
    problems,
    rootsOk,
    rootsChecked,
    counts: recs.reduce<Record<string, number>>((a, r) => ((a[r.action] = (a[r.action] ?? 0) + 1), a), {}),
    spentUsd: recs.reduce((a, r) => a + (r.fill?.spentUsd ?? 0), 0),
    burned: recs.reduce((a, r) => a + (r.fill?.burned ?? 0), 0),
    memos: recs.filter((r) => r.memo).length,
    unmemoed: recs.some((r) => r.memo) ? recs.filter((r) => !r.memo).map((r) => r.sliceId) : [],
    capChecks,
    // A decision dropped before its hour was rooted leaves no trace except its empty slot, so list every one.
    missingSlots: (() => {
      const out: string[] = [];
      const slotSec = m.slotMinutes * 60;
      for (let i = 1; i < recs.length; i++) {
        const a = slotOf(recs[i - 1].t, m.slotMinutes).slotStart;
        const b = slotOf(recs[i].t, m.slotMinutes).slotStart;
        for (let t = a + slotSec; t < b; t += slotSec) {
          const { day, k } = slotOf(t, m.slotMinutes);
          out.push(`${new Date(day * 86400 * 1000).toISOString().slice(0, 10).replaceAll("-", "")}-${String(k).padStart(3, "0")}`);
        }
      }
      return out;
    })(),
    // The ledger's last hour may still be open (its root comes when the hour ends or the desk stops).
    openHour: (() => {
      if (!recs.length) return null;
      const h = new Date(recs[recs.length - 1].t * 1000).toISOString().slice(0, 13);
      const n = recs.filter((r) => new Date(r.t * 1000).toISOString().slice(0, 13) === h).length;
      const c = roots.filter((x) => x.hour === h).reduce((a, x) => Math.max(a, x.decisions), 0);
      return c >= n ? null : { hour: h, uncovered: n - c };
    })(),
  };
}
