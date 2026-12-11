//! Harbor burner: the mainnet shape of Harbor's venue. It buys from a real pool and burns what it buys.
//!
//! The treasury's Squads spending limit pays USDC to this program's PDA, never to a wallet. In the same
//! transaction the permissionless `swap_and_burn` swaps every USDC the PDA holds through one pinned
//! Meteora DAMM v2 pool (a CPI the PDA signs), requires at least `min_out` tokens back, and burns all of
//! them. There is no withdraw and no admin, and every parameter is in the PDA's seeds (the two mints and
//! the pool), so creating it is permissionless and nobody can create it with other parameters.
//!
//! What a stolen executor key can still do: make the treasury buy and burn through that one pool, up to
//! the Squads cap, with a `min_out` it chooses. With a low floor it could sandwich its own buys, so the
//! worst case is losing part of the capped amount to price impact; it can never receive USDC or tokens.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
};
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_interface::{self, Burn, Mint, TokenAccount, TokenInterface};

declare_id!("HkgMWJrWGePRBj5Jb4NJHSVDYErpMeinA6ubwsdYstNs");

/// Meteora DAMM v2 (cp_amm), mainnet and devnet.
pub const DAMM_V2: Pubkey = pubkey!("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG");
/// DAMM v2's pool authority (a constant PDA of that program).
pub const DAMM_POOL_AUTHORITY: Pubkey = pubkey!("HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC");
/// DAMM v2's `swap` instruction discriminator, from its published IDL.
const DAMM_SWAP: [u8; 8] = [248, 198, 158, 145, 225, 117, 135, 200];

#[program]
pub mod harbor_burner {
    use super::*;

    /// Creates the burner for (USDC mint, token mint, pool) and its two token accounts. Permissionless:
    /// the seeds are the whole configuration.
    pub fn initialize(ctx: Context<Initialize>) -> Result<()> {
        require_keys_eq!(*ctx.accounts.pool.owner, DAMM_V2, BurnerError::NotDammPool);
        let b = &mut ctx.accounts.burner;
        b.usdc_mint = ctx.accounts.usdc_mint.key();
        b.token_mint = ctx.accounts.token_mint.key();
        b.pool = ctx.accounts.pool.key();
        b.total_usdc_in = 0;
        b.total_burned = 0;
        b.bump = ctx.bumps.burner;
        Ok(())
    }

    /// Swaps all the USDC the burner holds through the pinned pool and burns every token it gets back.
    pub fn swap_and_burn(ctx: Context<SwapAndBurn>, min_out: u64) -> Result<()> {
        let a = &ctx.accounts;
        let amount_in = a.burner_usdc.amount;
        require!(amount_in > 0, BurnerError::NothingPaid);
        require!(min_out > 0, BurnerError::NoFloor);
        let tokens_before = a.burner_token.amount;

        // DAMM v2 orders its accounts by the pool's token A / token B; the pool itself checks they match.
        let usdc_is_a = a.token_a_mint.key() == a.burner.usdc_mint;
        let (mint_a, mint_b) = (a.token_a_mint.key(), a.token_b_mint.key());
        require!(
            (usdc_is_a && mint_b == a.burner.token_mint) || (mint_b == a.burner.usdc_mint && mint_a == a.burner.token_mint),
            BurnerError::WrongMints
        );
        let (prog_a, prog_b) = if usdc_is_a {
            (a.usdc_token_program.key(), a.token_program.key())
        } else {
            (a.token_program.key(), a.usdc_token_program.key())
        };

        let mut data = DAMM_SWAP.to_vec();
        data.extend_from_slice(&amount_in.to_le_bytes());
        data.extend_from_slice(&min_out.to_le_bytes());
        let ix = Instruction {
            program_id: DAMM_V2,
            accounts: vec![
                AccountMeta::new_readonly(DAMM_POOL_AUTHORITY, false),
                AccountMeta::new(a.pool.key(), false),
                AccountMeta::new(a.burner_usdc.key(), false),
                AccountMeta::new(a.burner_token.key(), false),
                AccountMeta::new(a.token_a_vault.key(), false),
                AccountMeta::new(a.token_b_vault.key(), false),
                AccountMeta::new_readonly(mint_a, false),
                AccountMeta::new_readonly(mint_b, false),
                AccountMeta::new_readonly(a.burner.key(), true),
                AccountMeta::new_readonly(prog_a, false),
                AccountMeta::new_readonly(prog_b, false),
                // No referral account: nobody, the executor included, takes a referral fee.
                AccountMeta::new_readonly(DAMM_V2, false),
                AccountMeta::new_readonly(a.event_authority.key(), false),
                AccountMeta::new_readonly(DAMM_V2, false),
            ],
            data,
        };
        let infos = [
            a.pool_authority.to_account_info(),
            a.pool.to_account_info(),
            a.burner_usdc.to_account_info(),
            a.burner_token.to_account_info(),
            a.token_a_vault.to_account_info(),
            a.token_b_vault.to_account_info(),
            a.token_a_mint.to_account_info(),
            a.token_b_mint.to_account_info(),
            a.burner.to_account_info(),
            a.usdc_token_program.to_account_info(),
            a.token_program.to_account_info(),
            a.event_authority.to_account_info(),
            a.damm_program.to_account_info(),
        ];
        let usdc_mint = a.burner.usdc_mint;
        let token_mint = a.burner.token_mint;
        let pool = a.burner.pool;
        let seeds: &[&[u8]] = &[b"burner", usdc_mint.as_ref(), token_mint.as_ref(), pool.as_ref(), &[a.burner.bump]];
        invoke_signed(&ix, &infos, &[seeds])?;

        ctx.accounts.burner_token.reload()?;
        ctx.accounts.burner_usdc.reload()?;
        let bought = ctx.accounts.burner_token.amount.checked_sub(tokens_before).ok_or(BurnerError::Accounting)?;
        require!(bought >= min_out, BurnerError::Slippage);
        let spent = amount_in.checked_sub(ctx.accounts.burner_usdc.amount).ok_or(BurnerError::Accounting)?;

        // Burn everything the burner holds, so nothing can accumulate in it.
        let burn_amount = ctx.accounts.burner_token.amount;
        let a = &ctx.accounts;
        token_interface::burn(
            CpiContext::new_with_signer(
                a.token_program.key(),
                Burn { mint: a.token_mint.to_account_info(), from: a.burner_token.to_account_info(), authority: a.burner.to_account_info() },
                &[seeds],
            ),
            burn_amount,
        )?;

        let b = &mut ctx.accounts.burner;
        b.total_usdc_in = b.total_usdc_in.checked_add(spent).ok_or(BurnerError::Accounting)?;
        b.total_burned = b.total_burned.checked_add(burn_amount).ok_or(BurnerError::Accounting)?;
        emit!(BoughtAndBurned { usdc_in: spent, bought, burned: burn_amount, min_out });
        msg!("harbor-burner: in={} bought={} burned={}", spent, bought, burn_amount);
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct Burner {
    pub usdc_mint: Pubkey,
    pub token_mint: Pubkey,
    pub pool: Pubkey,
    pub total_usdc_in: u64,
    pub total_burned: u64,
    pub bump: u8,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub usdc_mint: InterfaceAccount<'info, Mint>,
    pub token_mint: InterfaceAccount<'info, Mint>,
    /// CHECK: must be owned by DAMM v2 (checked in the handler); its contents are DAMM v2's to check.
    pub pool: UncheckedAccount<'info>,
    #[account(
        init,
        payer = payer,
        space = 8 + Burner::INIT_SPACE,
        seeds = [b"burner", usdc_mint.key().as_ref(), token_mint.key().as_ref(), pool.key().as_ref()],
        bump
    )]
    pub burner: Account<'info, Burner>,
    #[account(init_if_needed, payer = payer, associated_token::mint = usdc_mint, associated_token::authority = burner, associated_token::token_program = usdc_token_program)]
    pub burner_usdc: InterfaceAccount<'info, TokenAccount>,
    #[account(init_if_needed, payer = payer, associated_token::mint = token_mint, associated_token::authority = burner, associated_token::token_program = token_program)]
    pub burner_token: InterfaceAccount<'info, TokenAccount>,
    pub usdc_token_program: Interface<'info, TokenInterface>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SwapAndBurn<'info> {
    #[account(
        mut,
        seeds = [b"burner", burner.usdc_mint.as_ref(), burner.token_mint.as_ref(), burner.pool.as_ref()],
        bump = burner.bump
    )]
    pub burner: Account<'info, Burner>,
    #[account(mut, associated_token::mint = burner.usdc_mint, associated_token::authority = burner, associated_token::token_program = usdc_token_program)]
    pub burner_usdc: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, associated_token::mint = burner.token_mint, associated_token::authority = burner, associated_token::token_program = token_program)]
    pub burner_token: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, address = burner.token_mint)]
    pub token_mint: InterfaceAccount<'info, Mint>,
    /// CHECK: pinned by the burner's seeds; DAMM v2 checks its state.
    #[account(mut, address = burner.pool)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: DAMM v2 checks it is the pool's token A vault.
    #[account(mut)]
    pub token_a_vault: UncheckedAccount<'info>,
    /// CHECK: DAMM v2 checks it is the pool's token B vault.
    #[account(mut)]
    pub token_b_vault: UncheckedAccount<'info>,
    /// CHECK: one of the burner's two mints (checked in the handler); DAMM v2 checks it against the pool.
    pub token_a_mint: UncheckedAccount<'info>,
    /// CHECK: as token_a_mint.
    pub token_b_mint: UncheckedAccount<'info>,
    /// CHECK: DAMM v2's constant pool authority.
    #[account(address = DAMM_POOL_AUTHORITY)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: DAMM v2's event authority PDA; DAMM v2 checks it.
    pub event_authority: UncheckedAccount<'info>,
    /// CHECK: the DAMM v2 program itself.
    #[account(address = DAMM_V2)]
    pub damm_program: UncheckedAccount<'info>,
    pub usdc_token_program: Interface<'info, TokenInterface>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[event]
pub struct BoughtAndBurned {
    pub usdc_in: u64,
    pub bought: u64,
    pub burned: u64,
    pub min_out: u64,
}

#[error_code]
pub enum BurnerError {
    #[msg("the pool is not a Meteora DAMM v2 pool")]
    NotDammPool,
    #[msg("no USDC to swap")]
    NothingPaid,
    #[msg("min_out must be set")]
    NoFloor,
    #[msg("token A/B mints are not the burner's two mints")]
    WrongMints,
    #[msg("bought less than min_out")]
    Slippage,
    #[msg("accounting overflow")]
    Accounting,
}
