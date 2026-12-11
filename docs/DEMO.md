# Three-minute demo script

Lines starting with `>` are spoken, about 205 words in all, or roughly 85 seconds at a normal pace. The rest of
the time goes to clicking. The bullets are what to show on screen.

**Before recording:**
- Run `npm run web`. It shows the checked-in runs in `examples/` and the reports in `web/data/`, not your own
  `state/`. Open http://localhost:4173.
- In a terminal, run `npm run verify -- --state examples/desk-devnet-burner --onchain` once and leave the output on
  screen. It reads devnet through a public, rate-limited RPC and can take a minute, so don't run it live.

**0:00–0:15 · The problem.** Title card, or the README's first screen.
> Solana projects spend real money buying back their tokens. Today someone clicks "swap" from a multisig, or
> hands a bot a hot key. Harbor buys on rules anyone can check, under a cap it can't break.

**0:15–0:45 · One live decision.** **Desk** tab, desk `devnet-burner`.
- The guard list: green or red, each with the CoinGecko evidence it used.
- The sizing chain: seven caps, one binds.
- A BUY in the **Ledger** (13:30Z): its receipt (price against the pool's mid) and the devnet transaction that
  settled it in one step: Squads spend, the burner buying from a DAMM v2 pool and burning, memo.
> CoinGecko's candles, trades and reserves decide when to buy and how much. Every decision, buy or not, gets a
> memo onchain with the hash of its evidence.

**0:45–1:15 · Two refusals.** **Ledger** tab.
- Open the 15:00Z SKIP: R2 refused because one wallet was 48.4% of the buys. Its memo is on devnet.
- Open the 13:49Z SKIP: a BUY whose floor came from the live market. PUMP had fallen and the test pool
  hadn't, so the pool would have given fewer tokens than that floor: DAMM v2 refused the slice in simulation,
  nothing moved, and the desk memoed the SKIP.
> It refuses when the volume is one wallet, and it won't take a worse price than the market's.

**1:15–1:50 · What a stolen key can do.** **Onchain controls** tab.
- The spending limit: $30 a day, one member (the executor), one destination (the burn program).
- Click the failed transactions on the explorer: overspend → `SpendingLimitExceeded`; pay itself →
  `InvalidDestination`; take the pool's USDC → refused by the token program. Then the kill switch: `HALT`.
> Even with the executor key stolen, the treasury can only buy and burn, at most the cap, and the thief gets
> nothing.

**1:50–2:10 · The real pool.** Same tab: the devnet burner card, then the mainnet-fork card.
- The burner the desk paid, deployed immutable on devnet, byte-for-byte the committed build.
- On a local copy of mainnet: 29.45 MET bought from the real MET/USDC pool and burned, 101.0 bps over spot
  against 101.1 predicted.
> For a token with a Meteora USDC pool, the money goes to our burner program, which buys there and burns what it gets.
> On a local copy of mainnet, it cost what our model predicted.

**2:10–2:35 · Are the numbers right?** **Backtest** tab, the warning card first.
> We preregistered a backtest that includes dead pools. The headline is mostly a falling market. What holds is
> narrower: the premium rule halves spending in price spikes. There's no timing edge, and we say so.

**2:35–3:00 · Check it yourself.** The terminal with the `verify --onchain` output.
> Every decision re-derived from the stored CoinGecko data, and every memo and every buy found on devnet as
> recorded. CoinGecko data decides every buy, Squads caps every dollar, and every decision has a receipt.
