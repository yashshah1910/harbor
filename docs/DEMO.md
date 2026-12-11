# Three-minute demo script

About 400 words of narration: read at a normal pace, it leaves time to click. Before recording, run
`npm run web` (it shows the checked-in runs in `examples/` and the reports in `web/data/`, not your own
`state/`) and open http://localhost:4173. Keep a terminal ready in the repo.

**0:00–0:15 · The problem.** (Title card, or the README's first screen.)
> Solana projects spend millions on buybacks. Pump.fun commits half its revenue to buying back PUMP. Today
> someone clicks "swap" from a multisig, or hands a bot a hot key. Harbor buys on rules anyone can check,
> under a cap it can't break even if it is hacked.

**0:15–0:50 · One live decision.** **Desk** tab, desk `devnet`.
- Point at the guard list: green or red, each with the CoinGecko evidence it used.
- Point at the sizing chain: seven caps, one binds.
- Open the last BUY: the receipt (price against the pool's mid), and the devnet transaction that settled it
  in one step: Squads spend, swap-and-burn, memo.
> CoinGecko's candles, trades and reserves decide when to buy and how much. Every decision, buy or not, gets a
> memo onchain with the hash of its evidence.

**0:50–1:10 · A refusal.** **Ledger** tab.
- Open the 07:16 SKIP row: R2 refused because one wallet was 47.3% of the buys. Its memo is on devnet, and its
  evidence hash is in that hour's Merkle root.
- Switch the desk picker to `devnet-codec` and open the 08:30 SKIP: a BUY whose floor came from the live market.
  The devnet venue would have burned fewer tokens than that, so the transaction failed in simulation and was
  never sent. Nothing moved.
> It refuses on bad data, and the floor comes from the market, not from the venue.

**1:10–1:50 · What a stolen key can do.** **Onchain controls** tab.
- The spending limit: $30 a day, one member (the executor), one destination (the burn program).
- Click the failed transactions on the explorer: overspend → `SpendingLimitExceeded`; pay itself →
  `InvalidDestination`; take the pool's USDC → refused by the token program. Then the kill switch: `HALT`.
> Even with the executor key stolen, the treasury can only buy and burn, at most the cap, and the key gets
> nothing.

**1:50–2:10 · The real pool.** Same tab, the mainnet-fork card.
- Harbor's burner buying from the real MET/USDC Meteora pool, on its real program and accounts: 29.45 MET
  bought and burned; 101.0 bps over spot against 101.1 predicted. At larger sizes the real pool is cheaper than
  the model predicts, so Harbor sizes conservatively.

**2:10–2:40 · Are the numbers right?** **Backtest** tab, the warning card first.
> We preregistered a backtest with dead pools. The headline looks good, but it is mostly a falling market. What
> holds is narrower: the premium rule halves spending in price spikes. There is no timing edge, and we publish
> that.

**2:40–3:00 · Check it yourself.** Terminal:

```bash
npm run verify -- --state examples/desk-devnet --onchain
```

> Every decision re-derived from stored CoinGecko data, every memo and every buy found on devnet as recorded.
> CoinGecko data decides every buy, Squads caps every dollar, and every decision has a receipt.
