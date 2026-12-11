//! Harbor venue: a constant-product pool that burns what it sells.
//!
//! The treasury's Squads spending limit pays USDC to this pool's PDA, never to a wallet. In the same
//! transaction, the permissionless `swap_and_burn` prices every USDC that arrived since the last call
//! on the pool's constant-product curve and burns that many tokens from the pool's own inventory.
//! Nothing ever leaves the pool: it has no withdraw instruction and no admin. So even a stolen
//! executor key can only make the treasury buy and burn at the pool's price, at most the cap per day.
//!
//! It stands in for a real AMM on devnet, where there is no market for the test tokens. On mainnet the
//! same shape (USDC in, swap, burn, nothing returned to the caller) would wrap a CPI into a real pool.
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, Token, TokenAccount};

declare_id!("2LMJr8o1emaPfXJXXPRAAJ4bNre79MHThFrUaZ5jySff");

#[program]
pub mod harbor_venue {
    use super::*;

    /// Creates the pool with its starting virtual reserves (atomic units) and fee. The parameters can
    /// never change afterwards. Inventory is whatever tokens are sent to the pool's token account.
    pub fn initialize(ctx: Context<Initialize>, reserve_usdc: u64, reserve_token: u64, fee_bps: u16) -> Result<()> {
        require!(reserve_usdc > 0 && reserve_token > 0, VenueError::BadReserves);
        require!(fee_bps < 10_000, VenueError::BadFee);
        let pool = &mut ctx.accounts.pool;
        pool.usdc_mint = ctx.accounts.usdc_mint.key();
        pool.token_mint = ctx.accounts.token_mint.key();
        pool.reserve_usdc = reserve_usdc;
        pool.reserve_token = reserve_token;
        pool.fee_bps = fee_bps;
        pool.usdc_seen = 0;
        pool.total_usdc_in = 0;
        pool.total_burned = 0;
        pool.bump = ctx.bumps.pool;
        Ok(())
    }

    /// Prices the USDC that arrived since the last call and burns that many tokens from inventory.
    pub fn swap_and_burn(ctx: Context<SwapAndBurn>, min_out: u64) -> Result<()> {
        let pool = &mut ctx.accounts.pool;
        let balance = ctx.accounts.pool_usdc.amount;
        let amount_in = balance.checked_sub(pool.usdc_seen).ok_or(VenueError::Accounting)?;
        require!(amount_in > 0, VenueError::NothingPaid);

        // out = y * in_after_fee / (x + in_after_fee), in u128 so nothing overflows.
        let in_after_fee = (amount_in as u128) * (10_000 - pool.fee_bps as u128) / 10_000;
        let out = (pool.reserve_token as u128) * in_after_fee / ((pool.reserve_usdc as u128) + in_after_fee);
        let out = u64::try_from(out).map_err(|_| VenueError::Accounting)?;
        require!(out >= min_out, VenueError::Slippage);
        require!(out > 0, VenueError::NothingPaid);
        require!(out <= ctx.accounts.pool_token.amount, VenueError::Inventory);

        let usdc_mint = pool.usdc_mint;
        let token_mint = pool.token_mint;
        let seeds: &[&[u8]] = &[b"pool", usdc_mint.as_ref(), token_mint.as_ref(), &[pool.bump]];
        token::burn(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Burn { mint: ctx.accounts.token_mint.to_account_info(), from: ctx.accounts.pool_token.to_account_info(), authority: pool.to_account_info() },
                &[seeds],
            ),
            out,
        )?;

        pool.reserve_usdc = pool.reserve_usdc.checked_add(amount_in).ok_or(VenueError::Accounting)?;
        pool.reserve_token = pool.reserve_token.checked_sub(out).ok_or(VenueError::Accounting)?;
        pool.usdc_seen = balance;
        pool.total_usdc_in = pool.total_usdc_in.checked_add(amount_in).ok_or(VenueError::Accounting)?;
        pool.total_burned = pool.total_burned.checked_add(out).ok_or(VenueError::Accounting)?;
        msg!("harbor-venue: in={} out={} burned", amount_in, out);
        emit!(SwappedAndBurned { amount_in, burned: out, reserve_usdc: pool.reserve_usdc, reserve_token: pool.reserve_token });
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct Pool {
    pub usdc_mint: Pubkey,
    pub token_mint: Pubkey,
    pub reserve_usdc: u64,
    pub reserve_token: u64,
    pub fee_bps: u16,
    /// The pool's USDC balance already priced; anything above it is new payment.
    pub usdc_seen: u64,
    pub total_usdc_in: u64,
    pub total_burned: u64,
    pub bump: u8,
}

#[event]
pub struct SwappedAndBurned {
    pub amount_in: u64,
    pub burned: u64,
    pub reserve_usdc: u64,
    pub reserve_token: u64,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + Pool::INIT_SPACE, seeds = [b"pool", usdc_mint.key().as_ref(), token_mint.key().as_ref()], bump)]
    pub pool: Account<'info, Pool>,
    pub usdc_mint: Account<'info, Mint>,
    pub token_mint: Account<'info, Mint>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SwapAndBurn<'info> {
    #[account(mut, seeds = [b"pool", pool.usdc_mint.as_ref(), pool.token_mint.as_ref()], bump = pool.bump)]
    pub pool: Account<'info, Pool>,
    // The canonical associated accounts only: an extra account someone opens with the pool as owner
    // must not be able to skew `usdc_seen`.
    #[account(associated_token::mint = pool.usdc_mint, associated_token::authority = pool)]
    pub pool_usdc: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = pool.token_mint, associated_token::authority = pool)]
    pub pool_token: Account<'info, TokenAccount>,
    #[account(mut, address = pool.token_mint)]
    pub token_mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
}

#[error_code]
pub enum VenueError {
    #[msg("reserves must be positive")]
    BadReserves,
    #[msg("fee must be below 100%")]
    BadFee,
    #[msg("no new USDC reached the pool")]
    NothingPaid,
    #[msg("would burn fewer tokens than min_out")]
    Slippage,
    #[msg("not enough token inventory")]
    Inventory,
    #[msg("arithmetic or accounting error")]
    Accounting,
}
