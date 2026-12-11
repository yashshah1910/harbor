// Harbor dashboard: renders /api/state (or the static snapshot) into five tabs. No framework.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (x, d = 2) => (x === null || x === undefined || !isFinite(x) ? "n/a" : Math.abs(x) >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : Math.abs(x) >= 1e4 ? `$${(x / 1e3).toFixed(1)}k` : `$${Number(x).toFixed(d)}`);
const bps = (x, d = 1) => (x === null || x === undefined || !isFinite(x) ? "n/a" : `${x > 0 ? "+" : ""}${x.toFixed(d)}`);
const pct = (x, d = 1) => (x === null || x === undefined || !isFinite(x) ? "n/a" : `${(x * 100).toFixed(d)}%`);
const time = (t) => new Date(t * 1000).toISOString().replace("T", " ").slice(0, 16) + "Z";
const short = (h, n = 10) => (h ? `${h.slice(0, n)}…` : "");
const pill = (s) => `<span class="pill ${esc(s)}">${esc(s === "CANT_CHECK" ? "CAN'T CHECK" : s === "NOT_RUN" ? "NOT RUN" : s)}</span>`;
const txLink = (memo) => {
  if (!memo) return "";
  if (memo.cluster === "devnet") return `<a class="mono" href="https://explorer.solana.com/tx/${esc(memo.signature)}?cluster=devnet" target="_blank" rel="noopener">${short(memo.signature, 12)}</a>`;
  return `<span class="mono" title="Recorded on the desk's local chain (LiteSVM running the mainnet Squads v4 build); not on a public cluster">${short(String(memo.signature).replace(/^local:/, ""), 12)} <span class="muted">local</span></span>`;
};
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
// Display names. The stored rule names are part of each decision's hashed evidence, so they stay as recorded.
const RULE_LABEL = { R0: "data freshness", R1: "LP pull", R2: "concentrated volume", R3: "price spike", R4: "quote gap", R5: "token safety", R6: "slippage ceiling", PX: "premium over 7d VWAP" };
// "38272s old" → "10.6 h old" for reading; the stored reason is unchanged.
// A failed slice stores the RPC's whole simulation log; show the program's own error instead.
const failed = (s) => {
  const m = /^execution failed:[\s\S]*?Error Code: (\w+)\. Error Number: (\d+)\. Error Message: ([^."]+)/.exec(s);
  return m ? `execution failed in simulation, nothing sent: ${m[1]} (${m[2]}), ${m[3]}` : s;
};
const ages = (s) => failed(String(s)).replace(/(\d+)s old/g, (_, n) => (n >= 3600 ? `${(n / 3600).toFixed(1)} h old` : n >= 120 ? `${Math.round(n / 60)} min old` : `${n}s old`));

const addrLink = (t, a) => (t?.chain === "devnet" ? `<a class="mono" href="https://explorer.solana.com/address/${esc(a)}?cluster=devnet" target="_blank" rel="noopener">${short(a, 12)}</a>` : `<span class="mono">${short(a, 12)}</span>`);

// The receipt. The spending limit pays one pinned pool, so the headline price is that pool's: the CPMM on its live
// reserves, against the mid of the same snapshot. Jupiter's best route across all pools (what the desk recorded as
// its quote) is shown apart, as a price the destination lock can't reach. A local/devnet fill on the venue pool is
// settlement: that pool's reserves move only with Harbor's own buys.
const pinnedBps = (f) => (f.cpmmPrice && f.arrivalPrice ? (f.cpmmPrice / f.arrivalPrice - 1) * 1e4 : f.isBps);
function receiptHtml(f, memo) {
  const price = f.cpmmPrice ?? f.fillPrice;
  const src = f.cpmmPrice ? "the pinned pool, on its live reserves" : f.priceSource === "jupiter" ? "Jupiter quote" : "fill";
  // Recorded against the stored fill price; restate it for the pinned pool's price.
  const vsRecent = f.vsRecentVwapBps != null ? ((1 + f.vsRecentVwapBps / 1e4) * (price / f.fillPrice) - 1) * 1e4 : null;
  const extra = `${vsRecent != null ? `, ${bps(vsRecent)} bps vs the last 5 min of trades` : ""}${f.slotParticipation != null ? `, ${pct(f.slotParticipation, 2)} of slot volume` : ""}`;
  const route = f.jupiterPrice && f.cpmmPrice ? ` <span class="muted">Best route across all pools (Jupiter) ${f.jupiterPrice.toPrecision(5)}, ${bps((f.jupiterPrice / f.cpmmPrice - 1) * 1e4)} bps vs the pinned pool: not reachable, since the spending limit pays one pool.</span>` : "";
  const viaBurner = /via the burner/.test(f.settlement?.venue ?? "");
  const settle = f.settlement
    ? `<div class="reason">Settled onchain ${viaBurner ? "through the burner: bought from a DAMM v2 pool of test mints and" : "on the venue pool:"} ${f.settlement.tokensBurned.toFixed(2)} test tokens burned at ${f.settlement.price.toPrecision(5)} ${txLink(memo)}</div>`
    : memo ? ` ${txLink(memo)}` : "";
  return `<p><b>Bought</b> ${usd(f.spentUsd)} at ${price.toPrecision(5)} (${src}): ${bps(pinnedBps(f))} bps vs the pool mid${extra}.${route}${settle}</p>`;
}

let S = null;

async function load() {
  try {
    const r = await fetch("/api/state", { cache: "no-store" });
    if (!r.ok) throw new Error();
    S = await r.json();
  } catch {
    // Static hosting: read the committed snapshot files directly.
    const get = async (p) => { try { const r = await fetch(p); return r.ok ? r.json() : null; } catch { return null; } };
    const snap = await get("data/snapshot.json");
    S = { mandate: null, desks: snap?.desks ?? [], watch: snap?.watch ?? [], source: snap ? `snapshot ${snap.generatedAt}` : "none", controls: (await get("data/controls-devnet.json")) ?? (await get("data/controls-local.json")), fork: await get("data/fork.json"), burnerDevnet: await get("data/burner-devnet.json"), backtest: await get("data/backtest.json"), calibration: await get("data/calibration.json") };
  }
  // Re-render only when the data changed, so an expanded row stays open (the page polls every minute).
  const sig = JSON.stringify([S.source, S.desks.map((d) => [d.name, d.records.length, d.records.at(-1)?.sliceId]), S.watch.map((w) => w.records?.at(-1)?.sliceId)]);
  if (sig === lastSig) return;
  lastSig = sig;
  render();
}
let lastSig = "";

let deskChoice = new URLSearchParams(location.search).get("desk");
function mainDesk() {
  if (!S.desks?.length) return null;
  return S.desks.find((d) => d.name === deskChoice) ?? S.desks.find((d) => d.name === "devnet-burner") ?? S.desks.find((d) => d.name === "devnet") ?? S.desks.find((d) => d.name === "local") ?? S.desks[0];
}

function render() {
  const d = mainDesk();
  // The run's own mandate (from its decisions), not whatever mandate.json the server found.
  const mh = d?.records?.[0]?.decision?.mandateHash ?? S.mandateHash;
  const picker =
    S.desks.length > 1
      ? `<select id="deskSel" aria-label="Desk run">${S.desks.map((x) => `<option value="${esc(x.name)}" ${x === d ? "selected" : ""}>${esc(x.name)} · ${plural(x.records.length, "decision")}</option>`).join("")}</select>`
      : d ? `<b>${esc(d.name)}</b>` : "";
  $("#meta").innerHTML = `${mh ? `mandate <b>${short(mh, 8)}</b> · ` : ""}source <b>${esc(S.source)}</b>${d ? ` · desk ${picker}` : ""}`;
  $("#deskSel")?.addEventListener("change", (e) => {
    deskChoice = e.target.value;
    render();
  });
  renderDesk(d);
  renderLedger(d);
  renderWatch();
  renderControls();
  renderBacktest();
  renderMethod();
}

function sizingChain(sz) {
  if (!sz) return "";
  const entries = Object.entries(sz.terms);
  const finite = entries.map(([, v]) => v).filter((v) => isFinite(v) && v > 0);
  const max = Math.log10(Math.max(...finite, 1) * 10);
  const label = { schedule: "schedule", participation: "participation ρ", participation_day: "day participation", impact: "impact cap", catchup: "catch-up cap", budget_day: "budget left today", onchain_cap: "onchain cap left" };
  const bars = entries
    .map(([k, v]) => {
      const w = v > 0 && isFinite(v) ? Math.max(1, (Math.log10(v * 10 + 1) / max) * 100) : 0;
      return `<div class="term ${k === sz.binding ? "bind" : ""}"><span>${label[k] ?? k}</span><div><div class="bar" style="width:${w.toFixed(1)}%"></div></div><span class="n">${usd(v)}</span></div>`;
    })
    .join("");
  const s = sz.schedule;
  return `<div class="chain">${bars}</div>
  <p class="note">Slice = the smallest term (<b>${esc(sz.binding)}</b>, log scale). Schedule = base ${usd(s.base)} × m(π) ${s.multiplier.toFixed(2)} + backlog ${usd(s.backlog)} / ${s.slotsLeft} slots left.
  ${sz.belowMin ? `Below the ${usd(sz.minSlice)} minimum, so it waits and the amount rolls into the backlog.` : `Slice: <b>${usd(sz.size)}</b>.`}</p>`;
}

function rulesGrid(rules) {
  return `<div class="rules">${rules.map((r) => `<span class="id">${esc(r.rule)}</span>${pill(r.status)}<span><b>${esc(RULE_LABEL[r.rule] ?? r.name)}</b> <span class="reason">${esc(r.reason)}</span></span>`).join("")}</div>`;
}

function renderDesk(d) {
  const el = $("#desk");
  if (!d) {
    el.innerHTML = `<div class="empty">No desk has run yet. Start one with <code>npm run desk -- --exec local</code>, then reload.</div>`;
    return;
  }
  const recs = d.records;
  const last = recs[recs.length - 1];
  const mem = d.memory ?? {};
  const tot = mem.totals ?? {};
  const cap = last?.ctx?.onchain;
  const counts = recs.reduce((a, r) => ((a[r.action] = (a[r.action] ?? 0) + 1), a), {});
  const t = d.treasury;
  // Runs settled on a Harbor program record the settlement on each fill; the oldest example predates the venue.
  const settledOnProgram = !!t?.venuePool || recs.some((r) => r.fill?.settlement);
  // The cap reading is taken before the decision's own fill; subtract it for what is left now.
  const left = cap?.remainingUsd != null ? Math.max(0, cap.remainingUsd - (last?.fill?.spentUsd ?? 0)) : null;
  el.innerHTML = `
  <div class="kpis">
    <div class="kpi"><div class="v">${usd(left)}</div><div class="l">left under the onchain cap after the latest decision${t ? ` (of ${usd(t.limit?.amount)})` : ""}</div></div>
    <div class="kpi"><div class="v">${usd(tot.spentUsd)}</div><div class="l">spent since start</div></div>
    <div class="kpi"><div class="v">${(tot.tokensBurned ?? 0).toLocaleString(undefined, { maximumFractionDigits: 0 })}</div><div class="l">${recs.some((r) => r.fill?.mode === "fork") ? "tokens bought and burned (on a mainnet fork)" : "test tokens burned (not mainnet)"}</div></div>
    <div class="kpi"><div class="v">${counts.BUY ?? 0} / ${counts.SKIP ?? 0} / ${counts.WAIT ?? 0}</div><div class="l">buys / refusals / waits (${plural(recs.length, "decision")}${(counts.PAUSE ?? 0) + (counts.HALT ?? 0) ? `, ${(counts.PAUSE ?? 0) + (counts.HALT ?? 0)} paused or halted` : ""})</div></div>
    <div class="kpi"><div class="v">${(d.roots ?? []).length}</div><div class="l">hourly Merkle roots committed</div></div>
  </div>
  ${t ? `<div class="card"><div class="row"><b>Blast radius</b><span class="reason">A leaked executor key can only send USDC to ${t?.settlement === "burner" ? "the burner, which can only swap it through one pinned DAMM v2 pool and burn what it gets" : settledOnProgram ? "the venue pool, which can only buy and burn" : "the venue (in this run, the stand-in from before the venue program)"}: at most the ${usd(left)} left this period plus a fresh ${usd(t.limit?.amount)} once Squads resets the limit (worst case 2 × the cap, a few minutes apart across the reset), and never to itself. Nothing else in the vault is reachable. Squads multisig ${addrLink(t, t.multisig)}, spending limit ${addrLink(t, t.spendingLimit)} on ${esc(t.chain)}${t.chain === "local" ? " (LiteSVM running the mainnet Squads v4 build)" : ""}.</span></div></div>` : ""}
  ${(d.roots ?? []).length ? `<div class="card"><div class="row"><b>Hourly Merkle roots</b><span class="reason">Each commits every decision of its hour, refusals included. ${t?.chain === "devnet" ? "Re-check them against the chain with <code>npm run verify -- --onchain</code>." : ""}</span></div>${d.roots.map((r) => `<div class="reason mono">${esc(r.hour)}:00 · ${plural(r.decisions, "decision")} · root ${short(r.root, 16)} ${r.signature ? txLink({ signature: r.signature, cluster: t?.chain ?? "local" }) : ""}</div>`).join("")}</div>` : ""}
  ${last ? `<h2>Latest decision · ${time(last.t)}</h2>
  <div class="card">
    <div class="row">${pill(last.action)} <b>${esc(ages(last.reason))}</b></div>
    <div class="row muted mono" style="margin-top:6px">price ${last.market.price?.toPrecision(5) ?? "n/a"} · 7d VWAP ${last.market.vwap7d?.toPrecision(5) ?? "n/a"} · premium ${pct(last.market.premium, 2)} · reserve ${usd(last.market.reserveUsd)} · ADTV28 ${usd(last.market.adtv28)}</div>
    ${rulesGrid(last.decision.rules)}
    ${sizingChain(last.decision.sizing)}
    ${last.fill ? receiptHtml(last.fill, last.memo) : last.memo ? `<p class="note">Refusal recorded onchain: ${txLink(last.memo)}</p>` : ""}
    <p class="note mono">evidence ${esc(last.evidenceHash)}</p>
  </div>` : ""}`;
}

function renderLedger(d) {
  const el = $("#ledger");
  if (!d) {
    el.innerHTML = `<div class="empty">No decisions yet.</div>`;
    return;
  }
  const rows = [...d.records].reverse();
  el.innerHTML = `<p class="note">Every decision, newest first: buys, refusals and waits. Each carries the hash of its full evidence (the parsed CoinGecko responses it used, each with its raw sha256), memo'd onchain and rolled into an hourly Merkle root. <code>npm run verify</code> re-derives each one. Click a row for the rule evidence.</p>
  <div class="table-wrap"><table>
  <thead><tr><th>Time (UTC)</th><th>Action</th><th class="num">Slice</th><th>Binding</th><th>Reason</th><th class="num">Premium</th><th class="num" title="the pinned pool's price for this size vs its mid, from the same reserve snapshot">Pinned pool vs mid (bps)</th><th>Onchain</th></tr></thead>
  <tbody>${rows
    .map(
      (r, i) => `<tr class="click" data-i="${i}"><td class="mono">${time(r.t)}</td><td>${pill(r.action)}</td><td class="num">${r.fill ? usd(r.fill.spentUsd) : r.decision.sizing ? `<span class="muted">${usd(r.decision.sizing.raw)}</span>` : ""}</td><td>${esc(r.decision.sizing?.binding ?? "")}</td><td class="reason">${r.fill ? esc(r.fill.cpmmPrice ? "receipt: pinned pool on live reserves" : r.fill.priceSource === "jupiter" ? "receipt: Jupiter quote" : "bought") + (r.fill.settlement ? esc(/via the burner/.test(r.fill.settlement.venue ?? "") ? ", settled through the burner" : ", settled on the venue") : "") : esc(ages(r.reason))}</td><td class="num">${pct(r.market.premium, 2)}</td><td class="num">${r.fill ? bps(pinnedBps(r.fill)) : ""}</td><td>${txLink(r.memo)}</td></tr>`,
    )
    .join("")}</tbody></table></div>`;
  el.querySelectorAll("tr.click").forEach((tr) =>
    tr.addEventListener("click", () => {
      const next = tr.nextElementSibling;
      if (next?.classList.contains("detail")) return next.remove();
      const r = rows[Number(tr.dataset.i)];
      const det = document.createElement("tr");
      det.className = "detail";
      det.innerHTML = `<td colspan="8">${rulesGrid(r.decision.rules)}${sizingChain(r.decision.sizing)}<pre>${esc(JSON.stringify(Object.fromEntries(r.decision.rules.map((x) => [x.rule, x.evidence])), null, 1))}</pre><p class="note mono">slice ${esc(r.sliceId)} · evidence ${esc(r.evidenceHash)} · raw ${esc(r.rawHash)}${r.notes?.length ? ` · ${esc(r.notes.join("; "))}` : ""}</p></td>`;
      tr.after(det);
    }),
  );
}

// How often each guard refused (SKIP/PAUSE) or couldn't check, over all of a pool's decisions. R2 counts volume
// concentrated in few wallets (round trips, one dominant buyer, few effective traders); on busy pools that is often
// arbitrage bots rather than wash trading, so its refusal rate is the cost of being conservative, shown here.
function refusalRates(recs) {
  if (!recs.length) return "";
  const c = {};
  for (const r of recs) for (const g of r.decision?.rules ?? []) if (g.status === "SKIP" || g.status === "PAUSE" || g.status === "CANT_CHECK") c[g.rule] = (c[g.rule] ?? 0) + 1;
  const parts = Object.entries(c).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${esc(k)} ${Math.round((100 * v) / recs.length)}%`);
  return parts.length ? parts.join(" · ") : `<span class="muted">none</span>`;
}

function renderWatch() {
  const el = $("#watch");
  const w = S.watch ?? [];
  if (!w.length) {
    el.innerHTML = `<div class="empty">The shadow watchlist has not run yet. Start it with <code>npm run watch</code>, then reload.</div>`;
    return;
  }
  const rows = w
    .map((p) => {
      const recs = p.records ?? [];
      const last = recs[recs.length - 1];
      const n = recs.reduce((a, r) => ((a[r.action] = (a[r.action] ?? 0) + 1), a), {});
      const blocking = (last?.decision?.rules ?? []).filter((r) => r.status === "SKIP" || r.status === "PAUSE" || r.status === "CANT_CHECK");
      const sym = p.mandate?.token?.symbol ?? short(p.pool, 6);
      return `<tr>
        <td><b>${esc(sym)}</b><div class="muted mono">${short(p.pool, 10)}</div></td>
        <td>${last ? pill(last.action) : ""}</td>
        <td>${last ? (blocking.length ? blocking.map((r) => `<div class="reason">${esc(r.rule)} ${pill(r.status)} ${esc(ages(r.reason))}</div>`).join("") : `<div>${esc(ages(last.reason))}</div>`) : ""}</td>
        <td class="mono">${usd(last?.market?.reserveUsd)}</td>
        <td class="mono">${pct(last?.market?.premium, 2)}</td>
        <td class="mono">${n.BUY ?? 0} / ${n.SKIP ?? 0} / ${(n.WAIT ?? 0) + (n.PAUSE ?? 0)}</td>
        <td class="mono">${refusalRates(recs)}</td>
        <td class="mono">${last ? time(last.t) : ""}<div class="muted">${last ? short(last.evidenceHash, 10) : ""}</div></td>
      </tr>`;
    })
    .join("");
  el.innerHTML = `${S.watchSource === "snapshot" ? `<p class="note">A snapshot of the operator's watchlist (<code>web/data/snapshot.json</code>); its evidence is not checked in. Run <code>npm run watch</code>, then <code>npm run web -- --live</code>, for your own.</p>` : ""}<p class="note">The same rules as the desk, run in paper mode on several pools at once. Nothing is bought. Every decision is stored with the CoinGecko data it was made from (parsed responses, each with its raw sha256), and its evidence hash, so each refusal was on record before anyone knew whether it was right. R2 refuses volume concentrated in few wallets (round trips, one dominant buyer, few effective traders). On busy pools much of that is arbitrage bots, not wash trading, so R2 is conservative by design; its refusal rate per pool is in the second-to-last column.</p>
  <div class="table-wrap"><table>
    <thead><tr><th>Token</th><th>Latest</th><th>Why</th><th>Reserve</th><th>Premium vs 7d VWAP</th><th>Buy / refuse / wait</th><th>Share of decisions each guard refused or couldn't check</th><th>Decided · evidence</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

function renderControls() {
  const el = $("#controls");
  const c = S.controls;
  if (!c) {
    el.innerHTML = `<div class="empty">Run <code>npm run devnet:controls</code> to produce the onchain-controls report.</div>`;
    return;
  }
  const get = (n) => c.steps.find((s) => s.step === n) ?? {};
  const setup = get("setup"), lim = get("limit"), slice = get("slice"), rogue = get("rogue"), wd = get("wrongDestination"), drain = get("venueDrain"), kill = get("kill");
  const vp = c.venueProgram;
  const link = (sig) => (c.chain === "devnet" ? `<a class="mono" target="_blank" rel="noopener" href="https://explorer.solana.com/tx/${esc(sig)}?cluster=devnet">${short(sig, 14)}</a>` : `<span class="mono">${short(sig, 14)}</span>`);
  const acct = (a) => (c.chain === "devnet" ? `<a class="mono" target="_blank" rel="noopener" href="https://explorer.solana.com/address/${esc(a)}?cluster=devnet">${short(a, 12)}</a>` : `<span class="mono">${short(a, 12)}</span>`);
  el.innerHTML = `<p class="note">The budget is enforced by the Squads v4 program, not by Harbor's code. Run ${c.chain === "local" ? `locally on LiteSVM with the mainnet Squads v4 program bytes${c.squadsProgram ? ` (sha256 <span class="mono">${short(c.squadsProgram.sha256, 12)}</span>${c.squadsProgram.pinned ? ", the pinned build" : ", NOT the pinned build"})` : ""} (keyless, free)` : `on Solana devnet${c.squadsProgram ? `, against the Squads v4 program deployed there (sha256 <span class="mono">${short(c.squadsProgram.sha256, 12)}</span>${c.squadsProgram.pinned ? ", the pinned mainnet build" : ", a different build from the mainnet one the local run pins; the controls held on both"})` : ""}`} at ${esc(c.at)}. <code>npm run devnet:controls</code> reruns it locally, keyless; add <code>-- --devnet</code> with a funded payer to rerun it on devnet.</p>
  ${vp ? `<p class="note">The spending limit pays only the venue program's pool ${setup.venuePool ? acct(setup.venuePool) : ""} (program ${c.chain === "devnet" ? `<a class="mono" target="_blank" rel="noopener" href="https://explorer.solana.com/address/${esc(vp.id)}?cluster=devnet">${short(vp.id, 12)}</a>` : `<span class="mono">${short(vp.id, 12)}</span>`}, sha256 <span class="mono">${short(vp.sha256, 12)}</span>${vp.immutable ? ", immutable" : ""}). It burns tokens for whatever USDC it receives and has no withdraw instruction and no admin, so the desk never holds the treasury's USDC or the tokens it buys.</p>` : ""}
  <ol class="steps">
    <li><span class="t">1. Treasury.</span> Autonomous 2-of-2 multisig ${acct(setup.multisig)}; vault funded with 1,000 mock USDC. ${(setup.signatures ?? []).map((s) => `<div class="reason">✓ ${esc(s.label)} ${link(s.signature)}</div>`).join("")}</li>
    <li><span class="t">2. Spending limit.</span> ${setup.spendingLimit ? `${acct(setup.spendingLimit)}: ` : ""}${usd(lim.amount)}/day, members = [executor], destinations = [${vp ? "venue pool" : "venue"}]. The executor is not a multisig member and cannot pay itself. The config transaction's memo carries the mandate hash <span class="mono">${short(c.mandateHash, 16)}</span>.</li>
    <li><span class="t">3. One atomic slice.</span> ${vp ? "spendingLimitUse into the pool → the pool's swap_and_burn → memo, signed by the executor alone" : "spendingLimitUse → swap → burnChecked → memo"}, in one transaction: spent ${usd(slice.usdcSpent)}, burned ${(slice.tokensBurned ?? 0).toFixed(2)} tokens at ${slice.fillPrice?.toPrecision(5)}. Cap left ${usd(slice.remainingAfter)}. ${link(slice.signature)}</li>
    <li><span class="t">4. Rogue overspend.</span> A compromised desk asks for more than the cap left: <span class="pill SKIP">${esc(rogue.error)}</span> from the Squads program.${rogue.signature ? ` ${link(rogue.signature)}${c.chain === "devnet" ? " (a failed transaction, kept onchain)" : ""}` : ""}</li>
    <li><span class="t">5. Wrong destination.</span> The executor tries to pay itself: <span class="pill SKIP">${esc(wd.error)}</span>.${wd.signature ? ` ${link(wd.signature)}${c.chain === "devnet" ? " (a failed transaction, kept onchain)" : ""}` : ""}</li>
    ${drain.error ? `<li><span class="t">6. Venue drain.</span> The executor tries to take the USDC the pool received: <span class="pill SKIP">${esc(drain.error)}</span> from the token program; only the pool PDA could sign that, and the program never does. ${drain.signature ? link(drain.signature) : ""}</li>` : ""}
    <li><span class="t">${drain.error ? 7 : 6}. Kill switch.</span> Both members execute RemoveSpendingLimit. Limit account exists: ${kill.limitExists}. Desk decision: <span class="pill HALT">${esc(kill.deskAction)}</span>. A $1 spend afterwards: <span class="pill SKIP">${esc(kill.spendAfterKill)}</span>${kill.spendAfterKillSignature ? ` ${link(kill.spendAfterKillSignature)}` : ""}.${(kill.signatures ?? []).map((s) => `<div class="reason">✓ ${esc(s.label)} ${link(s.signature)}</div>`).join("")}</li>
  </ol>`;
  el.innerHTML += burnerDevnetHtml(S.burnerDevnet);
  el.innerHTML += forkHtml(S.fork);
}


// The mainnet path on a fork: the burner swapping through a real Meteora DAMM v2 pool's accounts and program bytes.
function burnerDevnetHtml(b) {
  if (!b) return "";
  const x = (sig) => `https://explorer.solana.com/tx/${esc(sig)}?cluster=devnet`;
  const a = (addr) => `https://explorer.solana.com/address/${esc(addr)}?cluster=devnet`;
  const s = b.slice;
  return `<h2>The burner on devnet</h2>
  <div class="card"><p class="note">Harbor's burner, deployed on Solana devnet as <a href="${a(b.burner.id)}" target="_blank" rel="noopener">${short(b.burner.id, 12)}</a>: ${b.burner.immutable ? "<b>immutable</b>" : "upgradeable"}, ${b.burner.matchesCommittedBuild ? "byte-for-byte the committed build" : "NOT the committed build"}. Devnet has no MET, so it buys from a full-range Meteora DAMM v2 <a href="${a(b.pool.address)}" target="_blank" rel="noopener">pool of two test mints</a> on devnet's DAMM v2 program, priced like MET/USDC with the same ${b.pool.baseFeeBps} bps fee. The <a href="${a(b.treasury.spendingLimit)}" target="_blank" rel="noopener">spending limit</a> ($${b.treasury.hardCapUsd}/day) pays only the burner.</p>
  <ol class="steps">${b.steps.map((st) => `<li><span class="t">${st.ok ? pill("PASS") : pill("FAIL")}</span> <a href="${x(st.signature)}" target="_blank" rel="noopener">${esc(st.label)}</a>${st.error ? ` · <span class="mono">${esc(st.error)}</span>` : ""}</li>`).join("")}</ol>
  <p class="note">The slice: ${usd(s.usdcSpent)} out of the vault, ${s.bought.toFixed(4)} tokens bought and ${s.supplyBurned.toFixed(4)} burned, ${s.fillVsSpotBps.toFixed(1)} bps over the pool's spot against ${s.modeledBps.toFixed(1)} modeled (a full-range pool is constant-product). Each refusal was sent without preflight, so the failed transaction is onchain. Reproduce with <code>npm run devnet:burner</code> (needs a funded devnet payer).</p></div>`;
}

function forkHtml(f) {
  if (!f) return "";
  const s = f.slice, cg = f.coingecko;
  return `<h2>The mainnet path, on a mainnet fork</h2>
  <div class="card"><p class="note">On mainnet the spending limit's destination is Harbor's <b>burner</b> program (<span class="mono">${short(f.programs.burner.id, 12)}</span>): it swaps the USDC it receives through one pinned Meteora DAMM v2 pool by CPI, requires at least <code>min_out</code>, and burns everything it gets back. This ran in LiteSVM on the real DAMM v2 program bytes (sha256 <span class="mono">${short(f.programs.dammV2.sha256, 12)}</span>${f.programs.dammV2.pinned ? ", pinned" : ""}) and the real pool's accounts copied from mainnet at slot ${f.snapshot.slot.toLocaleString()}, with the Squads v4 mainnet build. Nothing was signed on mainnet, and the burner is deployed immutable on devnet (card above), not on mainnet.</p>
  <ul class="steps">
    <li><span class="t">Slice.</span> ${usd(s.usdcSpent)} out of the vault through the spending limit, ${usd(s.poolUsdcIn)} into the real pool's USDC vault, ${s.bought.toFixed(4)} tokens bought and ${s.supplyBurned.toFixed(4)} burned (the mint's supply fell by exactly that), one transaction signed by the executor alone.</li>
    <li><span class="t">Price.</span> Fill ${s.fillPrice.toPrecision(6)}: ${f.pool.fillVsSpotBps.toFixed(1)} bps over the pool's own spot (its base fee is ${f.pool.baseFeeBps} bps).${cg ? ` Harbor's model on CoinGecko's reserves predicted ${cg.modeledBps.toFixed(1)} bps; CoinGecko's price was ${cg.priceVsSpotBps.toFixed(1)} bps from the pool's spot at the snapshot.` : ""}</li>
    ${(f.impact ?? []).length ? `<li><span class="t">Impact.</span> The $5 fill is mostly the fee, so larger sizes are quoted on the same pool state (simulated, uncapped), bps over spot with the fee: ${f.impact.map((r) => `$${r.sizeUsd.toLocaleString()} pool <b>${r.poolBps.toFixed(0)}</b> vs model ${r.modelBps.toFixed(0)}`).join(" · ")}. The model overstates impact on this concentrated-liquidity pool, so it sizes conservatively.</li>` : ""}
    <li><span class="t">Refused.</span> A floor above what the pool gives: ${pill("SKIP")} ${esc(f.refusals.floorAboveQuote)} (nothing moves). Any other pool: ${esc(f.refusals.otherPool)}. More than the cap: ${esc(f.refusals.overCap)}. Paying the executor: ${esc(f.refusals.toExecutor)}.</li>
  </ul>
  <p class="note">Reproduce with <code>npm run fork</code> (keyless; the two program builds are fetched once from mainnet and checked against pinned hashes).</p></div>`;
}

function renderBacktest() {
  const el = $("#backtest");
  const b = S.backtest;
  if (!b) {
    el.innerHTML = `<div class="empty">No backtest results yet. <code>npm run backtest:fetch && npm run backtest:run</code>.</div>${calibrationHtml()}`;
    return;
  }
  const s = b.headline.summary;
  const line = (x) => `Harbor cheaper than TWAP in <b>${x.harborAheadOfTwap} of ${x.pools}</b> pools (median ${bps(x.medianC2VsTwapBps)} bps) and cheaper than one-shot in <b>${x.harborAheadOfOneshot} of ${x.pools}</b> (median ${bps(x.medianC2VsOneshotBps)} bps).`;
  const ci = (c) => (c.estimable === false ? `${bps(c.diffBps)} <span class="muted">(no CI)</span>` : `<span class="${c.hi < 0 ? "good" : c.lo > 0 ? "bad" : ""}">${bps(c.diffBps)}</span> <span class="muted">[${bps(c.lo, 0)}, ${bps(c.hi, 0)}]</span>`);
  el.innerHTML = `
  <p class="note">Pre-registered (<a href="prereg/PREREGISTRATION.md" target="_blank" rel="noopener">prereg/PREREGISTRATION.md</a>, committed after the window closed but before this repo fetched its data; dated amendments, each before any simulation, are listed at its end). Window ${esc(b.window)}, ${s.pools} PumpSwap / Meteora DAMM v2 pools including collapsed ones, the same USDC for every strategy. Data tier: ${esc(b.dataTier)}. Guards run: ${esc(b.guardsInC2.join(", "))}.</p>
  ${b.drivers?.testedSummary ? `<div class="card warn"><b>Read this before the headline: most of the gap is a falling market.</b>
    <span class="reason">${b.drivers.untested.length} of ${s.pools} pools never tested Harbor: too thin for even one $1 slice, so 100% of their budget was forced after the window (Forced column). On the ${b.drivers.testedSummary.pools} tested pools: ${line(b.drivers.testedSummary)}
    The median pool moved ${pct(b.drivers.medianWindowReturn, 0)}, so spending later won. Mean gap on tested pools ${bps(b.drivers.steps.mean.total)} bps = caps and deferral ${bps(b.drivers.steps.mean.capsAndDeferral)} + premium rule ${bps(b.drivers.steps.mean.premiumRule)} + guards ${bps(b.drivers.steps.mean.guards)}.<br>
    The premium rule's step is largely drift too (median ${bps(b.drivers.steps.median.premiumRule)} bps; caps and deferral median ${bps(b.drivers.steps.median.capsAndDeferral)}).<br>
    <b>No evidence of timing skill.</b> A same-dollars comparison gives Harbor ${bps(b.drivers.matched.medianBps)} bps, but randomized (sign-flipped) price paths give it ${(b.exploratoryDetrended?.drivers?.nullMatched ?? []).map((x) => bps(x.medianBps, 0)).join(", ")} bps: the benchmark favours Harbor by construction.<br>
    ${b.exploratoryDetrended ? `<b>With the trend removed</b> (exploratory): ${line(b.exploratoryDetrended.summary)}<br>` : ""}
    <b>At $10k/day the caps cost money:</b> ${line(b.fixedBudgets["$10000/day"])}</span></div>` : ""}
  <div class="grid2">
    <div class="card"><b>Whole window (preregistered).</b> ${line(s)}<br><span class="reason">Significant vs TWAP: ${s.significantlyBetterThanTwap} better, ${s.significantlyWorseThanTwap} worse.</span></div>
    <div class="card"><b>October</b> (labelled in-sample; nothing tuned). ${line(b.october.summary)}<br><b>November</b> (out-of-sample). ${line(b.november.summary)}</div>
    <div class="card"><b>Spend in reverted spikes</b> (avg share): one-shot ${pct(s.spikeShare.oneshot, 2)}, TWAP ${pct(s.spikeShare.twap, 2)}, Harbor ${pct(s.spikeShare.c2, 2)}. On tested pools: sizing only ${pct(b.drivers.testedSummary.spikeShareSteps.c0, 2)}, + premium rule ${pct(b.drivers.testedSummary.spikeShareSteps.c1, 2)}, + guards ${pct(b.drivers.testedSummary.spikeShareSteps.c2, 2)}: the premium rule does it, by design.<br><b>Realized participation (tested pools):</b> median pool's 95th-percentile slice ${pct(b.drivers.testedSummary.medianP95ParticipationHarbor, 0)} of slot volume; fills above 5% of realized slot volume: Harbor ${pct(b.drivers.testedSummary.slicesOver5pctHarbor / b.drivers.testedSummary.windowFills.c2, 1)}, TWAP ${pct(b.drivers.testedSummary.slicesOver5pctTwap / b.drivers.testedSummary.windowFills.twap, 1)}; into slots with no other trades: Harbor ${pct(b.drivers.testedSummary.zeroVolumeFills.c2 / b.drivers.testedSummary.windowFills.c2, 1)}, TWAP ${pct(b.drivers.testedSummary.zeroVolumeFills.twap / b.drivers.testedSummary.windowFills.twap, 1)}.<br><b>Cost against arrival (tested, median):</b> Harbor ${bps(b.drivers.medianIsBps.c2)} bps, TWAP ${bps(b.drivers.medianIsBps.twap)}, one-shot ${bps(b.drivers.medianIsBps.oneshot)}.<br>Harbor caps the expected and trailing volume, not the realized.</div>
  </div>
  <h2>Every pool, including the ones Harbor loses</h2>
  <p class="note">Average price paid vs window VWAP (bps, lower is better). Forced = share of Harbor's budget bought in the day after the window because its caps held it back. Harbor − other, bps, with a day-block bootstrap 95% CI; green = significantly cheaper, red = significantly dearer.</p>
  <div class="table-wrap"><table><thead><tr><th>Pool</th><th>Band</th><th class="num">B_d</th><th class="num">One-shot</th><th class="num">TWAP</th><th class="num">Harbor</th><th class="num">Forced</th><th class="num">Harbor − TWAP</th><th class="num">Harbor − one-shot</th><th>Cheapest</th><th>Why</th></tr></thead>
  <tbody>${b.headline.pools.map((p) => `<tr><td>${esc(p.name)}${p.dead ? ' <span class="pill WAIT">collapsed</span>' : ""}</td><td class="muted">${esc(p.band)}</td><td class="num">${usd(p.dailyBudget, 0)}</td><td class="num">${bps(p.oneshot.vsVwapBps)}</td><td class="num">${bps(p.twap.vsVwapBps)}</td><td class="num">${bps(p.c2.vsVwapBps)}</td><td class="num muted">${pct(p.c2.forcedUsd / p.c2.usd, 0)}</td><td class="num">${ci(p.c2VsTwap)}</td><td class="num">${ci(p.c2VsOneshot)}</td><td>${esc(p.winner)}</td><td class="reason">${esc(p.reason)}</td></tr>`).join("")}</tbody></table></div>
  <h2>Sensitivity</h2>
  <div class="table-wrap"><table><thead><tr><th>Parameter</th><th>Value</th><th class="num">Median Harbor − TWAP</th><th class="num">Pools ahead of TWAP</th><th class="num">Median Harbor − one-shot</th></tr></thead>
  <tbody>${b.sensitivity.map((r) => `<tr><td>${esc(r.param)}</td><td class="mono">${esc(r.value)}</td><td class="num">${bps(r.medianC2VsTwapBps)}</td><td class="num">${r.harborAheadOfTwap}</td><td class="num">${bps(r.medianC2VsOneshotBps)}</td></tr>`).join("")}</tbody></table></div>
  <p class="note">Fill model: ${esc(b.assumptions.fill)}. Depth: ${esc(b.assumptions.depth)}. Limits: ${esc(b.assumptions.caveats.join("; "))}. Generated ${esc(b.generatedAt)} from commit ${esc(b.codeCommit)}.</p>
  ${calibrationHtml()}`;
}

function calibrationHtml() {
  const c = S.calibration;
  if (!c?.rows?.length) return "";
  const f = (x) => (x === null || x === undefined ? "n/a" : x.toFixed(1));
  return `<h2>Is the impact model right? Model vs Jupiter quotes</h2>
  <p class="note">Premium over the pool mid (fee included) that Harbor's constant-product model predicts from CoinGecko reserves, against Jupiter quotes at the same moment: the pool's own venue only (direct), and Jupiter's best route. Median |model − direct| <b>${f(c.medianAbsErrDirectBps)} bps</b> over ${c.n} sizes. Quotes taken ${esc(c.generatedAt)}; read-only.</p>
  <div class="table-wrap"><table><thead><tr><th>Pool</th><th class="num">Size</th><th class="num">Depth</th><th class="num">Model (bps)</th><th class="num">Jupiter direct</th><th class="num">Model − direct</th><th class="num">Jupiter best route</th><th>Best route</th></tr></thead>
  <tbody>${c.rows.map((r) => `<tr><td>${esc(r.name)}</td><td class="num">${usd(r.sizeUsd, 0)}</td><td class="num">${usd(r.depthUsd, 0)}</td><td class="num">${f(r.modelBps)}</td><td class="num">${f(r.directBps)}</td><td class="num">${f(r.errDirectBps)}</td><td class="num">${f(r.bestBps)}</td><td class="reason">${esc(r.bestRoute ?? "")}</td></tr>`).join("")}</tbody></table></div>
  <p class="note">A negative best-route premium means another venue was cheaper than this pool's own mid. That gap is what a mainnet desk gains by routing through Jupiter instead of trading only on the pool it measures.</p>`;
}

function renderMethod() {
  $("#method").innerHTML = `
  <h2>Slice sizing</h2>
  <div class="formula">s = min( s_sched, s_part, s_part_day, s_imp, s_catchup, B_day_left, H_onchain_left );   s < s_min → wait
s_sched = B_d·h(k)·m(π) + backlog / slots_left          h(k): 14-day median intraday volume profile
m(π)    = clip(1 − π/π_max, 0, 1.5),  π = P / VWAP_7d − 1   no buying at π ≥ π_max (4%)
s_part  = ρ · min( ADTV_28d·h(k), clean volume last hour / 4 )   ρ = 5%: fake volume can't raise the cap
s_imp   = I_max · Y / (1 − f)                            curve premium ≤ 50 bps on CPMM reserves
s_catchup = max(κ·B_d/96, s_min),  H = (1 + C)·B_d enforced by the Squads spending limit</div>
  <h2>Guards (fail closed: missing data blocks the buy)</h2>
  <div class="formula">R0 freshness     newest candle / snapshot older than 5 min in a busy pool → can't check
R1 LP pull       net LP removal ≥ 10% of L = sqrt(xy) in 60 min → skip + 6 h cooldown; one removal ≥ 25% → pause 24 h
R2 concentrated  round-trip ≥ 40% of volume, one wallet ≥ 35% of buys, < 5 effective traders,
                 or volume ≥ 3× normal while traders ≤ 1.2× → skip
R3 spike         +8% in 1 h and ≥ 3% over VWAP → skip + 2 h cooldown; |P/TWAP_30m − 1| ≥ 3% → skip
PX premium       P ≥ (1 + π_max)·VWAP_7d → skip
R4 quote gap     executable Jupiter quote vs the CoinGecko CPMM model: > +50 bps or < −100 bps → skip
R5 token safety  mint/freeze authority changed or honeypot → pause until the multisig re-approves
R6 slippage      impact + 25 bps, clamped to [10, 100]; needing more → skip</div>
  <h2>Impact model</h2>
  <div class="formula">tokens_out = x·q′/(y + q′),  q′ = q(1 − f)     avg premium = (1 + q′/y)/(1 − f) − 1     post-trade mid = P(1 + q′/y)²</div>
  <p class="note">Exact for constant-product pools (PumpSwap, Meteora DAMM v2). Concentrated-liquidity and prop-AMM depth is not modeled; R4 checks the real route instead. No LLM sits in the money path: every reason string is a template filled from evidence fields.</p>
  <h2>Data</h2>
  <p class="note">CoinGecko onchain API: pool reserves with <code>include_composition</code> (x, y, L), 1-minute, 15-minute and hourly OHLCV (price, TWAP, VWAP_7d, ADTV_28d, intraday profile), the last 300 trades (round-trip and concentration statistics, unique traders), token info (mint/freeze authority, honeypot), and with an Analyst key <code>liquidity_events</code> and <code>megafilter</code>. Every value is stored with its endpoint, parameters, fetch time and body hash.</p>`;
}

document.querySelectorAll(".tabs button").forEach((b) =>
  b.addEventListener("click", () => {
    document.querySelectorAll(".tabs button").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.id === b.dataset.tab));
    try { localStorage.setItem("harbor-tab", b.dataset.tab); } catch {}
  }),
);
try { const t = localStorage.getItem("harbor-tab"); if (t) document.querySelector(`.tabs button[data-tab="${t}"]`)?.click(); } catch {}
load();
setInterval(load, 60_000);
