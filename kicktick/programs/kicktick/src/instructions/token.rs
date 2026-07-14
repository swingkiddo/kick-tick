use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, TokenAccount, TransferChecked};

use crate::{errors::KickTickError, state::Config};

pub fn validate_collateral(config: &Config, mint: &Account<Mint>, token_program: Pubkey) -> Result<()> {
    require_keys_eq!(mint.key(), config.collateral_mint, KickTickError::InvalidCollateralMint);
    require_keys_eq!(token_program, config.collateral_token_program, KickTickError::InvalidCollateralTokenProgram);
    require!(mint.decimals == config.collateral_decimals, KickTickError::InvalidCollateralDecimals);
    Ok(())
}

pub fn validate_user_vault(config: &Config, vault: &Account<TokenAccount>, authority: Pubkey) -> Result<()> {
    require_keys_eq!(vault.mint, config.collateral_mint, KickTickError::InvalidTokenAccount);
    require_keys_eq!(vault.owner, authority, KickTickError::InvalidTokenAccount);
    Ok(())
}

pub fn validate_user_custody(user: &crate::state::UserAccount, vault: &Account<TokenAccount>) -> Result<()> {
    validate_user_custody_amounts(user.available_balance, user.reserved_balance, vault.amount)
}

pub fn validate_market_liability(market: &crate::state::Market, vault: &Account<TokenAccount>) -> Result<()> {
    validate_market_liability_amounts(market.collateral, vault.amount)
}

pub fn validate_user_custody_amounts(available: u64, reserved: u64, vault: u64) -> Result<()> {
    let ledger = available.checked_add(reserved).ok_or(KickTickError::Overflow)?;
    require!(ledger <= vault, KickTickError::CollateralCustodyMismatch);
    Ok(())
}

pub fn validate_market_liability_amounts(liability: u64, vault: u64) -> Result<()> {
    require!(liability <= vault, KickTickError::CollateralLiabilityMismatch);
    Ok(())
}

pub fn assert_user_custody_delta(
    before_ledger: u64,
    before_vault: u64,
    after_ledger: u64,
    after_vault: u64,
    amount: u64,
    ledger_increases: bool,
) -> Result<()> {
    let expected_ledger = if ledger_increases {
        before_ledger.checked_add(amount).ok_or(KickTickError::Overflow)?
    } else {
        before_ledger.checked_sub(amount).ok_or(KickTickError::Overflow)?
    };
    let expected_vault = if ledger_increases {
        before_vault.checked_add(amount).ok_or(KickTickError::Overflow)?
    } else {
        before_vault.checked_sub(amount).ok_or(KickTickError::Overflow)?
    };
    require!(after_ledger == expected_ledger && after_vault == expected_vault, KickTickError::CollateralCustodyMismatch);
    Ok(())
}

pub fn assert_market_liability_delta(
    before_liability: u64,
    before_vault: u64,
    after_liability: u64,
    after_vault: u64,
    amount: u64,
    liability_increases: bool,
) -> Result<()> {
    let expected_liability = if liability_increases {
        before_liability.checked_add(amount).ok_or(KickTickError::Overflow)?
    } else {
        before_liability.checked_sub(amount).ok_or(KickTickError::Overflow)?
    };
    let expected_vault = if liability_increases {
        before_vault.checked_add(amount).ok_or(KickTickError::Overflow)?
    } else {
        before_vault.checked_sub(amount).ok_or(KickTickError::Overflow)?
    };
    require!(after_liability == expected_liability && after_vault == expected_vault, KickTickError::CollateralLiabilityMismatch);
    Ok(())
}

pub fn assert_terminal_market_sweep(
    before_liability: u64,
    before_vault: u64,
    after_liability: u64,
    after_vault: u64,
    transferred: u64,
) -> Result<()> {
    validate_market_liability_amounts(before_liability, before_vault)?;
    require!(transferred == before_vault, KickTickError::CollateralLiabilityMismatch);
    require!(after_liability == 0 && after_vault == 0, KickTickError::CollateralLiabilityMismatch);
    Ok(())
}

pub fn transfer_checked<'info>(
    token_program: AccountInfo<'info>, source: AccountInfo<'info>, mint: AccountInfo<'info>,
    destination: AccountInfo<'info>, authority: AccountInfo<'info>, amount: u64, decimals: u8,
    signer_seeds: Option<&[&[&[u8]]]>,
) -> Result<()> {
    let accounts = TransferChecked { from: source, mint, to: destination, authority };
    match signer_seeds {
        Some(seeds) => token::transfer_checked(CpiContext::new_with_signer(*token_program.key, accounts, seeds), amount, decimals),
        None => token::transfer_checked(CpiContext::new(*token_program.key, accounts), amount, decimals),
    }
}

pub fn price_cost(quantity: u64, price_bps: u16) -> Result<u64> {
    let value = (quantity as u128).checked_mul(price_bps as u128).ok_or(KickTickError::Overflow)?
        .checked_div(crate::constants::PRICE_SCALE_BPS as u128).ok_or(KickTickError::DivisionByZero)?;
    u64::try_from(value).map_err(|_| KickTickError::Overflow.into())
}

/// Maximum collateral required by a BUY order. Unlike execution cost, reserve
/// rounds up so a deterministic complete-set remainder can never exceed it.
pub fn price_cost_ceil(quantity: u64, price_bps: u16) -> Result<u64> {
    let numerator = (quantity as u128)
        .checked_mul(price_bps as u128)
        .ok_or(KickTickError::Overflow)?;
    let scale = crate::constants::PRICE_SCALE_BPS as u128;
    let value = numerator
        .checked_add(scale.checked_sub(1).ok_or(KickTickError::Overflow)?)
        .ok_or(KickTickError::Overflow)?
        .checked_div(scale)
        .ok_or(KickTickError::DivisionByZero)?;
    u64::try_from(value).map_err(|_| KickTickError::Overflow.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn error_name(result: Result<()>) -> String {
        match result.unwrap_err() {
            anchor_lang::error::Error::AnchorError(error) => error.error_name,
            error => panic!("expected AnchorError, got {error:?}"),
        }
    }

    #[test]
    fn buy_reserve_covers_complete_set_remainder() {
        assert_eq!(price_cost(101, 3_900).unwrap(), 39);
        assert_eq!(price_cost_ceil(101, 6_100).unwrap(), 62);
    }

    #[test]
    fn exact_prices_have_no_extra_reserve() {
        assert_eq!(price_cost_ceil(100_000, 3_900).unwrap(), 39_000);
    }

    #[test]
    fn custody_delta_rejects_ledger_or_vault_mismatch() {
        assert!(assert_user_custody_delta(100, 100, 90, 90, 10, false).is_ok());
        assert!(assert_user_custody_delta(100, 105, 90, 95, 10, false).is_ok());
        assert!(assert_user_custody_delta(100, 100, 90, 89, 10, false).is_err());
        assert!(assert_user_custody_delta(100, 100, 91, 110, 10, false).is_err());
    }

    #[test]
    fn liability_delta_allows_only_unaccounted_surplus() {
        assert!(assert_market_liability_delta(100, 100, 110, 110, 10, true).is_ok());
        assert!(assert_market_liability_delta(100, 105, 110, 115, 10, true).is_ok());
        assert!(assert_market_liability_delta(100, 105, 110, 114, 10, true).is_err());
    }

    #[test]
    fn preconditions_use_distinct_mismatch_errors() {
        assert_eq!(
            error_name(validate_user_custody_amounts(80, 21, 100)),
            "CollateralCustodyMismatch",
        );
        assert_eq!(
            error_name(validate_market_liability_amounts(101, 100)),
            "CollateralLiabilityMismatch",
        );
    }

    #[test]
    fn terminal_sweep_transfers_liability_and_unsolicited_surplus_exactly() {
        assert!(assert_terminal_market_sweep(100, 105, 0, 0, 105).is_ok());
        assert_eq!(
            error_name(assert_terminal_market_sweep(106, 105, 0, 0, 105)),
            "CollateralLiabilityMismatch",
        );
        assert!(assert_terminal_market_sweep(100, 105, 0, 1, 104).is_err());
    }

}
