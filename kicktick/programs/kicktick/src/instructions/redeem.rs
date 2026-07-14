use anchor_lang::prelude::*;
use anchor_spl::token::{self, CloseAccount, Mint, Token, TokenAccount};

use crate::constants::*;
use crate::errors::KickTickError;
use crate::instructions::token::{assert_market_liability_delta, assert_terminal_market_sweep, assert_user_custody_delta, validate_market_liability, validate_market_liability_amounts, validate_user_custody};
use crate::state::*;

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(mut, seeds = [SEED_USER, user.key().as_ref()], bump = user_account.bump, constraint = user_account.owner == user.key() @ KickTickError::Unauthorized)]
    pub user_account: Box<Account<'info, UserAccount>>,
    #[account(mut, seeds = [SEED_USER_VAULT, user.key().as_ref()], bump = user_account.vault_bump,
        token::mint = collateral_mint, token::authority = user_account, token::token_program = token_program)]
    pub user_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [SEED_MARKET, &market.fixture_id.to_le_bytes(), &[market.market_type as u8], &market.market_seq.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [SEED_MARKET_VAULT, market.key().as_ref()], bump = market.vault_bump,
        token::mint = collateral_mint, token::authority = market, token::token_program = token_program)]
    pub market_vault: Box<Account<'info, TokenAccount>>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump, constraint = config.is_compatible(config.to_account_info().data_len()) @ KickTickError::IncompatibleConfigLayout)] pub config: Box<Account<'info, Config>>,
    #[account(address = config.collateral_mint @ KickTickError::InvalidCollateralMint)] pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(address = config.collateral_token_program @ KickTickError::InvalidCollateralTokenProgram)] pub token_program: Program<'info, Token>,
    #[account(mut, seeds = [SEED_POSITION, market.key().as_ref(), user.key().as_ref()], bump = position.bump, constraint = position.owner == user.key() @ KickTickError::Unauthorized, constraint = position.market == market.key() @ KickTickError::InvalidAccountData)]
    pub position: Box<Account<'info, Position>>,
}

#[derive(Accounts)]
pub struct CleanupPosition<'info> {
    pub relayer: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump, constraint = config.is_compatible(config.to_account_info().data_len()) @ KickTickError::IncompatibleConfigLayout, constraint = config.relayer == relayer.key() @ KickTickError::UnauthorizedRelayer)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SEED_MARKET, &market.fixture_id.to_le_bytes(), &[market.market_type as u8], &market.market_seq.to_le_bytes()], bump = market.bump)]
    pub market: Account<'info, Market>,
    /// CHECK: receives the closed position's rent.
    #[account(mut)]
    pub position_owner: UncheckedAccount<'info>,
    #[account(mut, seeds = [SEED_POSITION, market.key().as_ref(), position_owner.key().as_ref()], bump = position.bump, constraint = position.owner == position_owner.key() @ KickTickError::Unauthorized, constraint = position.market == market.key() @ KickTickError::InvalidAccountData, close = position_owner)]
    pub position: Account<'info, Position>,
}

#[derive(Accounts)]
pub struct CloseMarketVault<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump, constraint = config.is_compatible(config.to_account_info().data_len()) @ KickTickError::IncompatibleConfigLayout, constraint = config.admin == authority.key() @ KickTickError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SEED_MARKET, &market.fixture_id.to_le_bytes(), &[market.market_type as u8], &market.market_seq.to_le_bytes()], bump = market.bump)]
    pub market: Account<'info, Market>,
    #[account(mut, seeds = [SEED_MARKET_VAULT, market.key().as_ref()], bump = market.vault_bump,
        token::mint = collateral_mint, token::authority = market, token::token_program = token_program)]
    pub market_vault: Account<'info, TokenAccount>,
    #[account(address = config.collateral_mint @ KickTickError::InvalidCollateralMint)] pub collateral_mint: Account<'info, Mint>,
    #[account(address = config.collateral_token_program @ KickTickError::InvalidCollateralTokenProgram)] pub token_program: Program<'info, Token>,
    #[account(mut,
        constraint = dust_recipient.mint == config.collateral_mint @ KickTickError::InvalidDustRecipient,
        constraint = dust_recipient.owner == config.dust_recipient @ KickTickError::InvalidDustRecipient)]
    pub dust_recipient: Account<'info, TokenAccount>,
    #[account(mut)]
    pub recipient: SystemAccount<'info>,
}

#[derive(Accounts)]
pub struct SweepTerminalDust<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump, constraint = config.is_compatible(config.to_account_info().data_len()) @ KickTickError::IncompatibleConfigLayout)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SEED_MARKET, &market.fixture_id.to_le_bytes(), &[market.market_type as u8], &market.market_seq.to_le_bytes()], bump = market.bump)]
    pub market: Account<'info, Market>,
    #[account(mut, seeds = [SEED_MARKET_VAULT, market.key().as_ref()], bump = market.vault_bump,
        token::mint = collateral_mint, token::authority = market, token::token_program = token_program)]
    pub market_vault: Account<'info, TokenAccount>,
    #[account(mut,
        constraint = dust_recipient.mint == config.collateral_mint @ KickTickError::InvalidDustRecipient,
        constraint = dust_recipient.owner == config.dust_recipient @ KickTickError::InvalidDustRecipient)]
    pub dust_recipient: Account<'info, TokenAccount>,
    #[account(address = config.collateral_mint @ KickTickError::InvalidCollateralMint)]
    pub collateral_mint: Account<'info, Mint>,
    #[account(address = config.collateral_token_program @ KickTickError::InvalidCollateralTokenProgram)]
    pub token_program: Program<'info, Token>,
}

pub fn claim_handler(ctx: Context<Claim>) -> Result<()> {
    let market_authority = ctx.accounts.market.to_account_info();
    let market = &mut ctx.accounts.market;
    validate_user_custody(&ctx.accounts.user_account, &ctx.accounts.user_vault)?;
    validate_market_liability(market, &ctx.accounts.market_vault)?;
    let user_ledger_before = ctx.accounts.user_account.available_balance.checked_add(ctx.accounts.user_account.reserved_balance).ok_or(KickTickError::Overflow)?;
    let user_vault_before = ctx.accounts.user_vault.amount;
    let market_liability_before = market.collateral;
    let market_vault_before = ctx.accounts.market_vault.amount;
    require!(
        matches!(market.status, MarketStatus::Resolved | MarketStatus::Voided),
        KickTickError::MarketNotConfirmed
    );
    validate_position_for_claim(&ctx.accounts.position, market.outcome_count)?;
    let payout = if market.status == MarketStatus::Resolved {
        let winner = market.winner.ok_or(KickTickError::MarketNotResolved)? as usize;
        require!(
            winner < market.outcome_count as usize,
            KickTickError::InvalidOutcomeIndex
        );
        ctx.accounts.position.shares[winner]
    } else {
        let mut value = 0u64;
        for index in 0..market.outcome_count as usize {
            value = value
                .checked_add(payout_for(
                    ctx.accounts.position.shares[index],
                    market.void_payout_bps[index],
                )?)
                .ok_or(KickTickError::Overflow)?;
        }
        value
    };
    if payout > 0 {
        transfer_market_balance(
            market,
            market_authority,
            ctx.accounts.market_vault.to_account_info(),
            ctx.accounts.user_vault.to_account_info(),
            ctx.accounts.token_program.to_account_info(),
            ctx.accounts.collateral_mint.to_account_info(),
            ctx.accounts.config.collateral_decimals,
            payout,
        )?;
        market.collateral = market.collateral.checked_sub(payout).ok_or(KickTickError::InsufficientLiquidity)?;
            ctx.accounts.user_account.available_balance = ctx
                .accounts
                .user_account
            .available_balance
            .checked_add(payout)
            .ok_or(KickTickError::Overflow)?;
    }
    ctx.accounts.position.claimed = true;
    ctx.accounts.user_vault.reload()?;
    ctx.accounts.market_vault.reload()?;
    let user_ledger_after = ctx.accounts.user_account.available_balance.checked_add(ctx.accounts.user_account.reserved_balance).ok_or(KickTickError::Overflow)?;
    assert_user_custody_delta(user_ledger_before, user_vault_before, user_ledger_after, ctx.accounts.user_vault.amount, payout, true)?;
    assert_market_liability_delta(market_liability_before, market_vault_before, market.collateral, ctx.accounts.market_vault.amount, payout, false)?;
    Ok(())
}

pub fn cleanup_position_handler(ctx: Context<CleanupPosition>) -> Result<()> {
    let market = &mut ctx.accounts.market;
    require!(
        matches!(market.status, MarketStatus::Resolved | MarketStatus::Voided),
        KickTickError::MarketNotConfirmed
    );
    validate_position_for_cleanup(&ctx.accounts.position, market.outcome_count)?;
    market.open_positions = market
        .open_positions
        .checked_sub(1)
        .ok_or(KickTickError::Overflow)?;
    Ok(())
}

fn validate_position_for_claim(position: &Position, outcome_count: u8) -> Result<()> {
    require!(!position.claimed, KickTickError::AlreadyClaimed);
    validate_position_is_unlocked(position, outcome_count)
}

fn validate_position_for_cleanup(position: &Position, outcome_count: u8) -> Result<()> {
    require!(position.claimed, KickTickError::PositionNotClaimed);
    validate_position_is_unlocked(position, outcome_count)
}

fn validate_position_is_unlocked(position: &Position, outcome_count: u8) -> Result<()> {
    require!(
        position.active_orders == 0,
        KickTickError::PositionHasActiveOrders
    );
    let locked_shares = position
        .locked_shares
        .get(..outcome_count as usize)
        .ok_or(KickTickError::InvalidOutcomeIndex)?;
    require!(
        locked_shares.iter().all(|shares| *shares == 0),
        KickTickError::PositionHasLockedShares
    );
    Ok(())
}

pub fn close_market_vault_handler(ctx: Context<CloseMarketVault>) -> Result<()> {
    validate_market_liability(&ctx.accounts.market, &ctx.accounts.market_vault)?;
    require!(
        matches!(
            ctx.accounts.market.status,
            MarketStatus::Resolved | MarketStatus::Voided
        ),
        KickTickError::MarketNotTerminal
    );
    require!(
        ctx.accounts.market.open_positions == 0,
        KickTickError::MarketNotTerminal
    );
    let amount = terminal_sweep_amount(
        ctx.accounts.market.status,
        ctx.accounts.market.open_positions,
        ctx.accounts.market.collateral,
        ctx.accounts.market_vault.amount,
    )?;
    let fixture = ctx.accounts.market.fixture_id.to_le_bytes();
    let market_type = [ctx.accounts.market.market_type as u8];
    let seq = ctx.accounts.market.market_seq.to_le_bytes();
    let bump = [ctx.accounts.market.bump];
    let seeds: &[&[u8]] = &[SEED_MARKET, &fixture, &market_type, &seq, &bump];
    if amount > 0 {
        let liability_before = ctx.accounts.market.collateral;
        let vault_before = ctx.accounts.market_vault.amount;
        transfer_market_balance(
            &ctx.accounts.market,
            ctx.accounts.market.to_account_info(),
            ctx.accounts.market_vault.to_account_info(),
            ctx.accounts.dust_recipient.to_account_info(),
            ctx.accounts.token_program.to_account_info(),
            ctx.accounts.collateral_mint.to_account_info(),
            ctx.accounts.config.collateral_decimals,
            amount,
        )?;
        ctx.accounts.market.collateral = 0;
        ctx.accounts.market_vault.reload()?;
        assert_terminal_market_sweep(liability_before, vault_before, ctx.accounts.market.collateral, ctx.accounts.market_vault.amount, amount)?;
        emit!(crate::TerminalDustSwept {
            market: ctx.accounts.market.key(),
            recipient: ctx.accounts.dust_recipient.key(),
            amount,
        });
    }
    token::close_account(CpiContext::new_with_signer(ctx.accounts.token_program.key(), CloseAccount {
        account: ctx.accounts.market_vault.to_account_info(), destination: ctx.accounts.recipient.to_account_info(),
        authority: ctx.accounts.market.to_account_info(),
    }, &[seeds]))
}

pub fn sweep_terminal_dust_handler(ctx: Context<SweepTerminalDust>) -> Result<()> {
    let market = &mut ctx.accounts.market;
    validate_market_liability(market, &ctx.accounts.market_vault)?;
    let amount = terminal_sweep_amount(
        market.status,
        market.open_positions,
        market.collateral,
        ctx.accounts.market_vault.amount,
    )?;

    if amount > 0 {
        let liability_before = market.collateral;
        let vault_before = ctx.accounts.market_vault.amount;
        transfer_market_balance(
            market,
            market.to_account_info(),
            ctx.accounts.market_vault.to_account_info(),
            ctx.accounts.dust_recipient.to_account_info(),
            ctx.accounts.token_program.to_account_info(),
            ctx.accounts.collateral_mint.to_account_info(),
            ctx.accounts.config.collateral_decimals,
            amount,
        )?;
        market.collateral = 0;
        ctx.accounts.market_vault.reload()?;
        assert_terminal_market_sweep(liability_before, vault_before, market.collateral, ctx.accounts.market_vault.amount, amount)?;
    }
    emit!(crate::TerminalDustSwept {
        market: market.key(),
        recipient: ctx.accounts.dust_recipient.key(),
        amount,
    });
    Ok(())
}

fn terminal_sweep_amount(
    status: MarketStatus,
    open_positions: u64,
    collateral: u64,
    vault_amount: u64,
) -> Result<u64> {
    require!(matches!(status, MarketStatus::Resolved | MarketStatus::Voided), KickTickError::MarketNotTerminal);
    require!(open_positions == 0, KickTickError::DustNotTerminal);
    validate_market_liability_amounts(collateral, vault_amount)?;
    Ok(vault_amount)
}

fn payout_for(shares: u64, bps: u16) -> Result<u64> {
    let payout = (shares as u128)
        .checked_mul(bps as u128)
        .ok_or(KickTickError::Overflow)?
        .checked_div(PRICE_SCALE_BPS as u128)
        .ok_or(KickTickError::DivisionByZero)?;
    u64::try_from(payout).map_err(|_| KickTickError::Overflow.into())
}
fn transfer_market_balance<'info>(
    market: &Market,
    authority: AccountInfo<'info>,
    source: AccountInfo<'info>,
    destination: AccountInfo<'info>,
    token_program: AccountInfo<'info>,
    mint: AccountInfo<'info>,
    decimals: u8,
    amount: u64,
) -> Result<()> {
    let fixture = market.fixture_id.to_le_bytes(); let market_type = [market.market_type as u8];
    let seq = market.market_seq.to_le_bytes(); let bump = [market.bump];
    let seeds: &[&[u8]] = &[SEED_MARKET, &fixture, &market_type, &seq, &bump];
    crate::instructions::token::transfer_checked(token_program, source, mint, destination,
        authority, amount, decimals, Some(&[seeds]))
}

#[cfg(test)]
mod tests {
    use super::{
        payout_for, terminal_sweep_amount, validate_position_for_claim,
        validate_position_for_cleanup, validate_position_is_unlocked,
    };
    use crate::state::{MarketStatus, Position};
    use anchor_lang::prelude::Pubkey;

    fn position(active_orders: u32, locked_shares: [u64; 3], claimed: bool) -> Position {
        Position {
            owner: Pubkey::new_unique(),
            market: Pubkey::new_unique(),
            shares: [100, 0, 0],
            locked_shares,
            active_orders,
            claimed,
            bump: 1,
        }
    }

    #[test]
    fn claim_guard_rejects_active_buy_or_sell_order_state() {
        assert!(validate_position_for_claim(&position(1, [0; 3], false), 2).is_err());
        assert!(validate_position_for_claim(&position(1, [100, 0, 0], false), 2).is_err());
    }

    #[test]
    fn claim_guard_rejects_locked_shares_without_active_orders() {
        assert!(validate_position_for_claim(&position(0, [0, 1, 0], false), 2).is_err());
    }

    #[test]
    fn claim_guard_accepts_fully_released_position() {
        assert!(validate_position_for_claim(&position(0, [0; 3], false), 2).is_ok());
    }

    #[test]
    fn claim_guard_checks_every_supported_outcome() {
        assert!(validate_position_is_unlocked(&position(0, [0, 0, 1], false), 2).is_ok());
        assert!(validate_position_is_unlocked(&position(0, [0, 0, 1], false), 3).is_err());
        assert!(validate_position_is_unlocked(&position(0, [0; 3], false), 4).is_err());
    }

    #[test]
    fn repeated_claim_and_cleanup_before_claim_are_rejected() {
        assert!(validate_position_for_claim(&position(0, [0; 3], true), 2).is_err());
        assert!(validate_position_for_cleanup(&position(0, [0; 3], false), 2).is_err());
        assert!(validate_position_for_cleanup(&position(0, [0; 3], true), 2).is_ok());
    }

    #[test]
    fn losing_position_has_a_valid_zero_payout() {
        assert_eq!(payout_for(0, 10_000).unwrap(), 0);
    }

    #[test]
    fn void_claims_round_down_and_leave_terminal_dust() {
        let claims = [
            payout_for(1, 5_000).unwrap(),
            payout_for(1, 5_000).unwrap(),
            payout_for(3, 3_334).unwrap(),
            payout_for(3, 3_333).unwrap(),
            payout_for(3, 3_333).unwrap(),
        ];
        assert_eq!(claims, [0, 0, 1, 0, 0]);
        assert_eq!(11u64 - claims.iter().sum::<u64>(), 10);
    }

    #[test]
    fn terminal_dust_requires_finalized_positions() {
        assert!(terminal_sweep_amount(MarketStatus::Voided, 1, 7, 7).is_err());
        assert_eq!(terminal_sweep_amount(MarketStatus::Voided, 0, 7, 7).unwrap(), 7);
    }

    #[test]
    fn terminal_sweep_includes_unsolicited_surplus_but_not_before_finality() {
        assert_eq!(terminal_sweep_amount(MarketStatus::Voided, 0, 7, 11).unwrap(), 11);
        assert_eq!(terminal_sweep_amount(MarketStatus::Resolved, 0, 0, 9).unwrap(), 9);
        assert!(terminal_sweep_amount(MarketStatus::Open, 0, 0, 9).is_err());
        assert!(terminal_sweep_amount(MarketStatus::Voided, 0, 12, 11).is_err());
        assert_eq!(terminal_sweep_amount(MarketStatus::Voided, 0, 0, 0).unwrap(), 0);
    }
}
