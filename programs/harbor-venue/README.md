# harbor-venue

The spending limit's only destination: a constant-product pool owned by a PDA that **burns what it sells**.

- `initialize(reserve_usdc, reserve_token, fee_bps)` creates the pool with fixed starting reserves. Nothing about it can change afterwards. There is no admin.
- `swap_and_burn(min_out)` is permissionless. It prices the USDC that reached the pool since the last call on the constant-product curve (after the fee) and burns that many tokens from the pool's own inventory. It fails if the burn would be below `min_out`.
- There is no withdraw instruction. The pool's token accounts are the canonical associated accounts of the PDA, so only the program could move them, and it never does except to burn.

So the Squads spending limit pays USDC into a program that can only buy and burn. A stolen executor key can make the treasury buy at the pool's price, at most the cap per day, and nothing else: it can't pay itself (Squads: `InvalidDestination`), and it can't take what the pool received (token program: owner does not match).

It stands in for a real AMM on devnet, where the test tokens have no market. Its reserves start at the live pool's (from CoinGecko) and then move only with Harbor's own buys, so fills on it are recorded as *settlement*. The receipt's price claims come from the live market. On mainnet the same shape (USDC in, swap, burn, nothing back to the caller) would wrap a CPI into a real pool.

## Deployed

Devnet: `2LMJr8o1emaPfXJXXPRAAJ4bNre79MHThFrUaZ5jySff`, **immutable** (upgrade authority removed). `npm run devnet:controls -- --devnet` checks that the deployed bytes equal `harbor_venue.so` here and that the program is immutable, before it runs.

## Build

The committed `harbor_venue.so` is what LiteSVM loads in the tests and what is deployed, so nothing here needs a Rust toolchain to run. To rebuild it (Anchor 1.2.2, Solana platform tools v1.58):

```bash
cargo-build-sbf --tools-version v1.58 --arch v3
```

SBPF v3, because devnet no longer accepts new v0–v2 programs (SIMD-0500).
