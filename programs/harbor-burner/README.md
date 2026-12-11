# harbor-burner

The mainnet shape of Harbor's venue. The treasury's Squads spending limit pays USDC to this program's PDA. In the same transaction the permissionless `swap_and_burn(min_out)`:

1. swaps every USDC the PDA holds through **one pinned Meteora DAMM v2 pool**, by CPI signed by the PDA;
2. requires at least `min_out` tokens back (DAMM v2 enforces the same floor);
3. burns every token the PDA holds.

There is no withdraw and no admin. The PDA's seeds are the whole configuration (`"burner"`, USDC mint, token mint, pool), so creating it is permissionless and nobody can create it with other parameters. The referral slot of the swap is always empty, so nobody, the executor included, takes a referral fee.

## Proven on a mainnet fork

`npm run fork` (and `test/fork.test.ts`) run it in LiteSVM with:

- Meteora DAMM v2's real program bytes, read once from mainnet and checked against a pinned sha256 (`967ff9fb…`);
- the MET/USDC pool `BnztueWcXv93mgW7yJe8WYpnCxpz34nujPhfjQT6SLu1`'s five accounts (pool, both vaults, both mints) as they were at one mainnet slot, committed in [`fork/met-usdc.json`](fork/met-usdc.json) with CoinGecko's view of the pool at the same moment;
- the Squads v4 mainnet build, with a spending limit whose only destination is the burner.

On that fork a $5 slice moved $5 out of the vault and into the real pool's USDC vault, bought 29.45 MET and burned all of it (the mint's supply fell by exactly that), at 101.0 bps over the pool's own spot: its 100 bps base fee plus impact. Harbor's model on CoinGecko's reserves predicted 101.1 bps. At $5 that is almost all fee (the model's impact term is 1 bp), so the fork also quotes larger sizes on the same pool state: $1,000 costs 108 bps on the real pool against 113 modeled, $8,694 (1% of the USDC side) 163 against 202, $43,471 (5%) 409 against 606. DAMM v2 concentrates liquidity, so the pool is deeper than a constant-product pool with the same reserves; Harbor's model overstates impact on it and sizes conservatively. A floor above what the pool gives fails the whole slice with DAMM v2's `ExceededSlippage`; any other pool fails `ConstraintAddress`; the Squads cap and destination lock still hold.

Refresh the snapshot (read-only) with `npm run fork -- --snapshot`.

## Deployed on devnet

[`HkgMWJrWGePRBj5Jb4NJHSVDYErpMeinA6ubwsdYstNs`](https://explorer.solana.com/address/HkgMWJrWGePRBj5Jb4NJHSVDYErpMeinA6ubwsdYstNs?cluster=devnet) on Solana devnet, **immutable** (no upgrade authority), byte-for-byte the committed `harbor_burner.so`. `npm run devnet:burner` checks both, creates a full-range DAMM v2 pool of two test mints on devnet's DAMM v2 program, and runs a slice and four refusals through a Squads spending limit; the transactions are linked in the [main README](../../README.md#the-burner-on-devnet).

## What a stolen executor key can still do

Make the treasury buy and burn through that one pool, up to the Squads cap (2 × H across a period reset), with a `min_out` it chooses. With a floor of 1 it could sandwich its own buys and capture part of the capped amount as price impact. It can never receive the USDC or the tokens. The desk sets `min_out` from the market (this size at the live mid after the pool's fee, less the slippage R6 approved), but the program can't tell an honest floor from a dishonest one without an onchain oracle.

## Build

```bash
cargo-build-sbf --tools-version v1.58 --arch v3
```

Anchor 1.2.2 with anchor-spl's `token` and `token_2022` interfaces, so Token-2022 mints work too. `Cargo.lock` is committed, so a rebuild with the same toolchain gives the same bytes. The committed `harbor_burner.so` (sha256 `f7061c6523070ea96a3dc89cb0f2f2d8f1e53c8e21ecc904483e8142d9298233`) is what the fork loads; running Harbor needs no Rust toolchain.

`initialize` uses `init_if_needed` for the burner's two token accounts, so creating them first (anyone can create an associated token account) can't block it; a test does exactly that.
