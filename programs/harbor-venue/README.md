# harbor-venue

The spending limit's only destination: a constant-product pool owned by a PDA that **burns what it sells**.

- `initialize(reserve_usdc, reserve_token, fee_bps)` creates the pool with fixed starting reserves. Nothing about it can change afterwards. There is no admin.
- `swap_and_burn(min_out)` is permissionless. It prices the USDC that reached the pool since the last call on the constant-product curve (after the fee) and burns that many tokens from the pool's own inventory. It fails if the burn would be below `min_out`.
- There is no withdraw instruction. The pool's token accounts are the canonical associated accounts of the PDA, so only the program could move them, and it never does except to burn.

So the Squads spending limit pays USDC into a program that can only buy and burn. A stolen executor key can make the treasury buy at the pool's price, at most the cap per Squads period (twice the cap across a reset), and nothing else: it can't pay itself (Squads: `InvalidDestination`), and it can't take what the pool received (token program: owner does not match).

It stands in for a real AMM on devnet, where the test tokens have no market. Its reserves start at the live pool's (from CoinGecko) and then move only with Harbor's own buys, so fills on it are recorded as *settlement*. The receipt's price claims come from the live market. On mainnet the same shape (USDC in, swap, burn, nothing back to the caller) wraps a CPI into a real pool: that is [`harbor-burner`](../harbor-burner), proven on a mainnet fork and deployed on devnet.

## Deployed

Devnet: `2LMJr8o1emaPfXJXXPRAAJ4bNre79MHThFrUaZ5jySff`, **immutable** (upgrade authority removed). `npm run devnet:controls -- --devnet` checks that the deployed bytes equal `harbor_venue.so` here and that the program is immutable, before it runs.

## Build

The committed `harbor_venue.so` is what LiteSVM loads in the tests and what is deployed, so nothing here needs a Rust toolchain to run. To rebuild it (Anchor 1.2.2, Solana platform tools v1.58):

```bash
cargo-build-sbf --tools-version v1.58 --arch v3
```

SBPF v3, because devnet no longer accepts new v0–v2 programs (SIMD-0500). Rebuilding from this source and the committed `Cargo.lock` with that toolchain reproduces the committed file byte for byte (sha256 `5e84ec1d240e052fe51dd0ac8264b667a838de37fd985f1e14353737001ca3a4`; checked by cleaning the crate and recompiling), so source → `.so` → deployed bytes can each be checked. It is not a Docker-pinned `solana-verify` build, so another machine's toolchain could in principle differ.

## What it is not

- **Not a market.** Reserves are virtual numbers set at `initialize` (the live pool's, read from CoinGecko). The tokens it burns are test tokens minted into its inventory in advance, and the USDC it receives stays in it forever. On mainnet, as built, a treasury would lock USDC and burn tokens it already owned, which is not a buyback. The mainnet version is [`harbor-burner`](../harbor-burner), which CPIs into a real Meteora DAMM v2 pool so the tokens come from the market; it is proven on a mainnet fork and deployed on devnet, not on mainnet.
- **Anyone can create a pool.** `initialize` is permissionless and the pool PDA is seeded only by the two mints, so on a real mint someone could create it first with other reserves or fee. Setup would then fail rather than reuse it. A mainnet version should seed the PDA with the treasury too.
- **Its own slippage check is weak by itself.** `min_out` is whatever the caller passes. The desk passes the market floor: this size at the live pool's mid, less the slippage R6 approved, so a venue worse than the market fails the slice.
