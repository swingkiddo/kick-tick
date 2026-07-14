use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::constants::*;
use crate::errors::KickTickError;
use crate::instructions::token::{assert_market_liability_delta, assert_user_custody_delta, validate_market_liability, validate_user_custody, validate_user_vault};
use crate::state::*;

#[derive(Accounts)]
pub struct SettleCompleteSet<'info> {
    #[account(mut)]
    pub relayer: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump, constraint = config.is_compatible(config.to_account_info().data_len()) @ KickTickError::IncompatibleConfigLayout, constraint = config.relayer == relayer.key() @ KickTickError::UnauthorizedRelayer)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_MARKET, &market.fixture_id.to_le_bytes(), &[market.market_type as u8], &market.market_seq.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [SEED_MARKET_VAULT, market.key().as_ref()], bump = market.vault_bump,
        token::mint = collateral_mint, token::authority = market, token::token_program = token_program)]
    pub market_vault: Box<Account<'info, TokenAccount>>,
    #[account(address = config.collateral_mint @ KickTickError::InvalidCollateralMint)] pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(address = config.collateral_token_program @ KickTickError::InvalidCollateralTokenProgram)] pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct SettleShareTrade<'info> {
    #[account(mut)]
    pub relayer: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump, constraint = config.is_compatible(config.to_account_info().data_len()) @ KickTickError::IncompatibleConfigLayout, constraint = config.relayer == relayer.key() @ KickTickError::UnauthorizedRelayer)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_MARKET, &market.fixture_id.to_le_bytes(), &[market.market_type as u8], &market.market_seq.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(address = config.collateral_mint @ KickTickError::InvalidCollateralMint)] pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(address = config.collateral_token_program @ KickTickError::InvalidCollateralTokenProgram)] pub token_program: Program<'info, Token>,
    /// CHECK: signatures are authenticated by the configured relayer.
    pub buyer: UncheckedAccount<'info>,
    #[account(mut, seeds = [SEED_USER, buyer.key().as_ref()], bump = buyer_account.bump, constraint = buyer_account.owner == buyer.key() @ KickTickError::Unauthorized)]
    pub buyer_account: Box<Account<'info, UserAccount>>,
    #[account(mut, seeds = [SEED_USER_VAULT, buyer.key().as_ref()], bump = buyer_account.vault_bump,
        token::mint = collateral_mint, token::authority = buyer_account, token::token_program = token_program)]
    pub buyer_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [SEED_POSITION, market.key().as_ref(), buyer.key().as_ref()], bump = buyer_position.bump, constraint = buyer_position.owner == buyer.key() @ KickTickError::Unauthorized, constraint = buyer_position.market == market.key() @ KickTickError::InvalidAccountData)]
    pub buyer_position: Box<Account<'info, Position>>,
    #[account(mut, seeds = [SEED_ORDER, buyer.key().as_ref(), &buyer_order.nonce.to_le_bytes()], bump = buyer_order.bump)]
    pub buyer_order: Box<Account<'info, OrderAccount>>,
    /// CHECK: signatures are authenticated by the configured relayer.
    pub seller: UncheckedAccount<'info>,
    #[account(mut, seeds = [SEED_USER, seller.key().as_ref()], bump = seller_account.bump, constraint = seller_account.owner == seller.key() @ KickTickError::Unauthorized)]
    pub seller_account: Box<Account<'info, UserAccount>>,
    #[account(mut, seeds = [SEED_USER_VAULT, seller.key().as_ref()], bump = seller_account.vault_bump,
        token::mint = collateral_mint, token::authority = seller_account, token::token_program = token_program)]
    pub seller_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [SEED_POSITION, market.key().as_ref(), seller.key().as_ref()], bump = seller_position.bump, constraint = seller_position.owner == seller.key() @ KickTickError::Unauthorized, constraint = seller_position.market == market.key() @ KickTickError::InvalidAccountData)]
    pub seller_position: Box<Account<'info, Position>>,
    #[account(mut, seeds = [SEED_ORDER, seller.key().as_ref(), &seller_order.nonce.to_le_bytes()], bump = seller_order.bump)]
    pub seller_order: Box<Account<'info, OrderAccount>>,
}

#[derive(Accounts)]
pub struct MergeParticipant<'info> {
    /// CHECK: authenticated by the configured relayer through the matching order.
    pub owner: UncheckedAccount<'info>,
    #[account(mut, seeds = [SEED_USER, owner.key().as_ref()], bump = account.bump, constraint = account.owner == owner.key() @ KickTickError::Unauthorized)]
    pub account: Box<Account<'info, UserAccount>>,
    #[account(mut, seeds = [SEED_USER_VAULT, owner.key().as_ref()], bump = account.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut)]
    pub order: Box<Account<'info, OrderAccount>>,
}

#[derive(Accounts)]
pub struct SettleMerge<'info> {
    #[account(mut)]
    pub relayer: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump, constraint = config.is_compatible(config.to_account_info().data_len()) @ KickTickError::IncompatibleConfigLayout, constraint = config.relayer == relayer.key() @ KickTickError::UnauthorizedRelayer)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_MARKET, &market.fixture_id.to_le_bytes(), &[market.market_type as u8], &market.market_seq.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [SEED_MARKET_VAULT, market.key().as_ref()], bump = market.vault_bump,
        token::mint = collateral_mint, token::authority = market, token::token_program = token_program)]
    pub market_vault: Box<Account<'info, TokenAccount>>,
    #[account(address = config.collateral_mint @ KickTickError::InvalidCollateralMint)] pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(address = config.collateral_token_program @ KickTickError::InvalidCollateralTokenProgram)] pub token_program: Program<'info, Token>,
    pub yes: MergeParticipant<'info>,
    pub no: MergeParticipant<'info>,
}

pub fn settle_complete_set_handler<'info>(
    ctx: Context<'info, SettleCompleteSet<'info>>,
    fill_seq: u64,
    prices_bps: Vec<u16>,
    quantity: u64,
) -> Result<()> {
    validate_market_liability(&ctx.accounts.market, &ctx.accounts.market_vault)?;
    let market_liability_before = ctx.accounts.market.collateral;
    let market_vault_before = ctx.accounts.market_vault.amount;
    check_fill(&ctx.accounts.market, fill_seq, quantity)?;
    let outcome_count = ctx.accounts.market.outcome_count as usize;
    require!(outcome_count == 2, KickTickError::BinaryMarketOnly);
    require!(prices_bps.len() == outcome_count, KickTickError::InvalidOutcomeCount);
    require!(ctx.remaining_accounts.len() == outcome_count * 4, KickTickError::InvalidAccountData);
    check_complete_prices(&prices_bps)?;

    let market_key = ctx.accounts.market.key();
    let mut owners = [Pubkey::default(); MAX_OUTCOMES];
    let mut costs = [0u64; 2];
    let mut capacities = [0u64; 2];
    for outcome in 0..outcome_count {
        let order = Account::<OrderAccount>::try_from(&ctx.remaining_accounts[outcome * 4 + 2])?;
        costs[outcome] = order_fill_cost(&order, quantity, prices_bps[outcome])?;
        capacities[outcome] = order.reserved_collateral;
    }
    normalize_complete_set_costs(&mut costs, &capacities, quantity)?;
    let mut total_cost = 0u64;
    for outcome in 0..outcome_count {
        let accounts = &ctx.remaining_accounts[outcome * 4..outcome * 4 + 4];
        let (owner, cost) = settle_remaining_participant(
            ctx.program_id,
            accounts,
            &ctx.accounts.market_vault.to_account_info(),
            &ctx.accounts.collateral_mint.to_account_info(),
            &ctx.accounts.token_program.to_account_info(),
            ctx.accounts.config.collateral_mint,
            ctx.accounts.config.collateral_decimals,
            market_key,
            outcome as u8,
            prices_bps[outcome],
            quantity,
            &owners[..outcome],
            costs[outcome],
        )?;
        owners[outcome] = owner;
        total_cost = total_cost.checked_add(cost).ok_or(KickTickError::Overflow)?;
    }
    require!(total_cost == quantity, KickTickError::Overflow);
    record_complete_fill(&mut ctx.accounts.market, quantity)?;
    ctx.accounts.market_vault.reload()?;
    assert_market_liability_delta(market_liability_before, market_vault_before, ctx.accounts.market.collateral, ctx.accounts.market_vault.amount, quantity, true)
}

pub fn settle_share_trade_handler(
    ctx: Context<SettleShareTrade>,
    fill_seq: u64,
    outcome: u8,
    price: u16,
    quantity: u64,
) -> Result<()> {
    require!(
        ctx.accounts.buyer.key() != ctx.accounts.seller.key(),
        KickTickError::InvalidAccountData
    );
    check_fill(&ctx.accounts.market, fill_seq, quantity)?;
    validate_user_custody(&ctx.accounts.buyer_account, &ctx.accounts.buyer_vault)?;
    validate_user_custody(&ctx.accounts.seller_account, &ctx.accounts.seller_vault)?;
    let market_liability_before = ctx.accounts.market.collateral;
    let buyer_ledger_before = ctx.accounts.buyer_account.available_balance.checked_add(ctx.accounts.buyer_account.reserved_balance).ok_or(KickTickError::Overflow)?;
    let seller_ledger_before = ctx.accounts.seller_account.available_balance.checked_add(ctx.accounts.seller_account.reserved_balance).ok_or(KickTickError::Overflow)?;
    let buyer_vault_before = ctx.accounts.buyer_vault.amount;
    let seller_vault_before = ctx.accounts.seller_vault.amount;
    require!(ctx.accounts.market.outcome_count == 2, KickTickError::BinaryMarketOnly);
    check_price(price)?;
    require!(
        outcome < ctx.accounts.market.outcome_count,
        KickTickError::InvalidOutcomeIndex
    );
    let i = outcome as usize;
    validate_order(&ctx.accounts.buyer_order, ctx.accounts.buyer.key(), ctx.accounts.market.key(), OrderSide::Buy, outcome, price, quantity)?;
    validate_order(&ctx.accounts.seller_order, ctx.accounts.seller.key(), ctx.accounts.market.key(), OrderSide::Sell, outcome, price, quantity)?;
    require!(ctx.accounts.seller_position.locked_shares[i] >= quantity, KickTickError::InsufficientShares);
    let market_key = ctx.accounts.market.key();
    validate_position(
        &mut ctx.accounts.buyer_position,
        ctx.accounts.buyer.key(),
        market_key,
    )?;
    let cost = order_fill_cost(&ctx.accounts.buyer_order, quantity, price)?;
    transfer_reserved_collateral(
        &mut ctx.accounts.buyer_account,
        ctx.accounts.buyer_vault.to_account_info(),
        ctx.accounts.seller_vault.to_account_info(),
        ctx.accounts.token_program.to_account_info(),
        ctx.accounts.collateral_mint.to_account_info(),
        ctx.accounts.buyer.key(),
        cost,
        ctx.accounts.config.collateral_decimals,
    )?;
    ctx.accounts.buyer_order.reserved_collateral = ctx.accounts.buyer_order.reserved_collateral.checked_sub(cost).ok_or(KickTickError::Overflow)?;
    consume_buy_order(
        &mut ctx.accounts.buyer_order,
        &mut ctx.accounts.buyer_account,
        &mut ctx.accounts.buyer_position,
        quantity,
    )?;
    ctx.accounts.seller_order.remaining_quantity = ctx.accounts.seller_order.remaining_quantity.checked_sub(quantity).ok_or(KickTickError::Overflow)?;
    update_order_after_fill(&mut ctx.accounts.seller_order, &mut ctx.accounts.seller_position)?;
    ctx.accounts.seller_account.available_balance = ctx
        .accounts
        .seller_account
        .available_balance
        .checked_add(cost)
        .ok_or(KickTickError::Overflow)?;
    ctx.accounts.seller_position.shares[i] = ctx.accounts.seller_position.shares[i]
        .checked_sub(quantity)
        .ok_or(KickTickError::Overflow)?;
    ctx.accounts.seller_position.locked_shares[i] = ctx.accounts.seller_position.locked_shares[i]
        .checked_sub(quantity)
        .ok_or(KickTickError::Overflow)?;
    ctx.accounts.buyer_position.shares[i] = ctx.accounts.buyer_position.shares[i]
        .checked_add(quantity)
        .ok_or(KickTickError::Overflow)?;
    ctx.accounts.market.total_volume = ctx
        .accounts
        .market
        .total_volume
        .checked_add(quantity)
        .ok_or(KickTickError::Overflow)?;
    ctx.accounts.market.fill_sequence = ctx
        .accounts
        .market
        .fill_sequence
        .checked_add(1)
        .ok_or(KickTickError::Overflow)?;
    ctx.accounts.buyer_vault.reload()?;
    ctx.accounts.seller_vault.reload()?;
    let buyer_ledger_after = ctx.accounts.buyer_account.available_balance.checked_add(ctx.accounts.buyer_account.reserved_balance).ok_or(KickTickError::Overflow)?;
    let seller_ledger_after = ctx.accounts.seller_account.available_balance.checked_add(ctx.accounts.seller_account.reserved_balance).ok_or(KickTickError::Overflow)?;
    assert_user_custody_delta(buyer_ledger_before, buyer_vault_before, buyer_ledger_after, ctx.accounts.buyer_vault.amount, cost, false)?;
    assert_user_custody_delta(seller_ledger_before, seller_vault_before, seller_ledger_after, ctx.accounts.seller_vault.amount, cost, true)?;
    require!(ctx.accounts.market.collateral == market_liability_before, KickTickError::CollateralLiabilityMismatch);
    Ok(())
}

pub fn settle_merge_handler(
    ctx: Context<SettleMerge>,
    fill_seq: u64,
    quantity: u64,
) -> Result<()> {
    require!(
        ctx.accounts.yes.owner.key() != ctx.accounts.no.owner.key(),
        KickTickError::InvalidAccountData
    );
    check_fill(&ctx.accounts.market, fill_seq, quantity)?;
    require!(ctx.accounts.market.outcome_count == 2, KickTickError::BinaryMarketOnly);
    validate_market_liability(&ctx.accounts.market, &ctx.accounts.market_vault)?;
    let market_key = ctx.accounts.market.key();
    validate_merge_participant(&ctx.accounts.yes, market_key, &ctx.accounts.config, ctx.program_id)?;
    validate_merge_participant(&ctx.accounts.no, market_key, &ctx.accounts.config, ctx.program_id)?;
    validate_order(
        &ctx.accounts.yes.order,
        ctx.accounts.yes.owner.key(),
        market_key,
        OrderSide::Sell,
        0,
        ctx.accounts.yes.order.price_bps,
        quantity,
    )?;
    validate_order(
        &ctx.accounts.no.order,
        ctx.accounts.no.owner.key(),
        market_key,
        OrderSide::Sell,
        1,
        ctx.accounts.no.order.price_bps,
        quantity,
    )?;
    check_price(ctx.accounts.yes.order.price_bps)?;
    check_price(ctx.accounts.no.order.price_bps)?;
    let price_sum = ctx.accounts.yes.order.price_bps
        .checked_add(ctx.accounts.no.order.price_bps)
        .ok_or(KickTickError::Overflow)?;
    require!(price_sum <= PRICE_SCALE_BPS, KickTickError::InvalidOrder);
    require!(
        ctx.accounts.yes.position.shares[0] >= quantity
            && ctx.accounts.yes.position.locked_shares[0] >= quantity
            && ctx.accounts.no.position.shares[1] >= quantity
            && ctx.accounts.no.position.locked_shares[1] >= quantity,
        KickTickError::InsufficientShares
    );

    let payouts = merge_payouts(
        quantity,
        ctx.accounts.yes.order.price_bps,
        ctx.accounts.no.order.price_bps,
    )?;
    let market_liability_before = ctx.accounts.market.collateral;
    let market_vault_before = ctx.accounts.market_vault.amount;
    let yes_ledger_before = ctx.accounts.yes.account.available_balance
        .checked_add(ctx.accounts.yes.account.reserved_balance)
        .ok_or(KickTickError::Overflow)?;
    let no_ledger_before = ctx.accounts.no.account.available_balance
        .checked_add(ctx.accounts.no.account.reserved_balance)
        .ok_or(KickTickError::Overflow)?;
    let yes_vault_before = ctx.accounts.yes.vault.amount;
    let no_vault_before = ctx.accounts.no.vault.amount;

    let fixture_id = ctx.accounts.market.fixture_id.to_le_bytes();
    let market_type = [ctx.accounts.market.market_type as u8];
    let market_seq = ctx.accounts.market.market_seq.to_le_bytes();
    let market_bump = [ctx.accounts.market.bump];
    let market_seeds: &[&[u8]] = &[
        SEED_MARKET,
        &fixture_id,
        &market_type,
        &market_seq,
        &market_bump,
    ];
    crate::instructions::token::transfer_checked(
        ctx.accounts.token_program.to_account_info(),
        ctx.accounts.market_vault.to_account_info(),
        ctx.accounts.collateral_mint.to_account_info(),
        ctx.accounts.yes.vault.to_account_info(),
        ctx.accounts.market.to_account_info(),
        payouts[0],
        ctx.accounts.config.collateral_decimals,
        Some(&[market_seeds]),
    )?;
    crate::instructions::token::transfer_checked(
        ctx.accounts.token_program.to_account_info(),
        ctx.accounts.market_vault.to_account_info(),
        ctx.accounts.collateral_mint.to_account_info(),
        ctx.accounts.no.vault.to_account_info(),
        ctx.accounts.market.to_account_info(),
        payouts[1],
        ctx.accounts.config.collateral_decimals,
        Some(&[market_seeds]),
    )?;

    consume_sell_order(
        &mut ctx.accounts.yes.order,
        &mut ctx.accounts.yes.position,
        0,
        quantity,
    )?;
    consume_sell_order(
        &mut ctx.accounts.no.order,
        &mut ctx.accounts.no.position,
        1,
        quantity,
    )?;
    ctx.accounts.yes.account.available_balance = ctx.accounts.yes.account.available_balance
        .checked_add(payouts[0])
        .ok_or(KickTickError::Overflow)?;
    ctx.accounts.no.account.available_balance = ctx.accounts.no.account.available_balance
        .checked_add(payouts[1])
        .ok_or(KickTickError::Overflow)?;
    ctx.accounts.market.collateral = ctx.accounts.market.collateral
        .checked_sub(quantity)
        .ok_or(KickTickError::Overflow)?;
    ctx.accounts.market.total_volume = ctx.accounts.market.total_volume
        .checked_add(quantity)
        .ok_or(KickTickError::Overflow)?;
    ctx.accounts.market.fill_sequence = ctx.accounts.market.fill_sequence
        .checked_add(1)
        .ok_or(KickTickError::Overflow)?;

    ctx.accounts.market_vault.reload()?;
    ctx.accounts.yes.vault.reload()?;
    ctx.accounts.no.vault.reload()?;
    let yes_ledger_after = ctx.accounts.yes.account.available_balance
        .checked_add(ctx.accounts.yes.account.reserved_balance)
        .ok_or(KickTickError::Overflow)?;
    let no_ledger_after = ctx.accounts.no.account.available_balance
        .checked_add(ctx.accounts.no.account.reserved_balance)
        .ok_or(KickTickError::Overflow)?;
    assert_market_liability_delta(
        market_liability_before,
        market_vault_before,
        ctx.accounts.market.collateral,
        ctx.accounts.market_vault.amount,
        quantity,
        false,
    )?;
    assert_user_custody_delta(
        yes_ledger_before,
        yes_vault_before,
        yes_ledger_after,
        ctx.accounts.yes.vault.amount,
        payouts[0],
        true,
    )?;
    assert_user_custody_delta(
        no_ledger_before,
        no_vault_before,
        no_ledger_after,
        ctx.accounts.no.vault.amount,
        payouts[1],
        true,
    )
}

fn check_fill(market: &Market, fill_seq: u64, quantity: u64) -> Result<()> {
    require!(
        market.status == MarketStatus::Open,
        KickTickError::MarketNotOpen
    );
    require!(
        Clock::get()?.unix_timestamp < market.expires_at,
        KickTickError::DeadlinePassed
    );
    require!(
        fill_seq == market.fill_sequence,
        KickTickError::InvalidFillSequence
    );
    require!(
        quantity >= MIN_TRADE_QUANTITY,
        KickTickError::QuantityTooSmall
    );
    Ok(())
}
fn check_price(price: u16) -> Result<()> {
    require!(
        (MIN_PRICE_BPS..=MAX_PRICE_BPS).contains(&price),
        KickTickError::InvalidPrice
    );
    require!(price % PRICE_TICK_BPS == 0, KickTickError::InvalidPriceTick);
    Ok(())
}
fn check_complete_prices(prices: &[u16]) -> Result<()> {
    let mut sum = 0u16;
    for price in prices {
        check_price(*price)?;
        sum = sum.checked_add(*price).ok_or(KickTickError::Overflow)?;
    }
    require!(sum == PRICE_SCALE_BPS, KickTickError::InvalidPriceSum);
    Ok(())
}
fn record_complete_fill(market: &mut Market, quantity: u64) -> Result<()> {
    market.collateral = market
        .collateral
        .checked_add(quantity)
        .ok_or(KickTickError::Overflow)?;
    market.total_volume = market
        .total_volume
        .checked_add(quantity)
        .ok_or(KickTickError::Overflow)?;
    market.fill_sequence = market
        .fill_sequence
        .checked_add(1)
        .ok_or(KickTickError::Overflow)?;
    Ok(())
}

fn merge_payouts(quantity: u64, yes_price: u16, no_price: u16) -> Result<[u64; 2]> {
    let no_payout = price_cost(quantity, no_price)?;
    let yes_payout = quantity.checked_sub(no_payout).ok_or(KickTickError::Overflow)?;
    require!(
        yes_payout >= price_cost(quantity, yes_price)?,
        KickTickError::InvalidOrder
    );
    Ok([yes_payout, no_payout])
}

fn consume_sell_order(
    order: &mut OrderAccount,
    position: &mut Position,
    outcome: usize,
    quantity: u64,
) -> Result<()> {
    order.remaining_quantity = order.remaining_quantity
        .checked_sub(quantity)
        .ok_or(KickTickError::Overflow)?;
    position.shares[outcome] = position.shares[outcome]
        .checked_sub(quantity)
        .ok_or(KickTickError::Overflow)?;
    position.locked_shares[outcome] = position.locked_shares[outcome]
        .checked_sub(quantity)
        .ok_or(KickTickError::Overflow)?;
    update_order_after_fill(order, position)
}
#[allow(clippy::too_many_arguments)]
fn settle_remaining_participant<'info>(
    program_id: &Pubkey,
    accounts: &'info [AccountInfo<'info>],
    market_vault: &AccountInfo<'info>,
    collateral_mint: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
    expected_mint: Pubkey,
    decimals: u8,
    market_key: Pubkey,
    outcome: u8,
    price: u16,
    quantity: u64,
    previous_owners: &[Pubkey],
    exact_cost: u64,
) -> Result<(Pubkey, u64)> {
    let user_info = &accounts[0];
    let vault_info = &accounts[1];
    let order_info = &accounts[2];
    let position_info = &accounts[3];
    require!(user_info.is_writable && vault_info.is_writable && order_info.is_writable && position_info.is_writable, KickTickError::InvalidAccountData);
    require_keys_eq!(*user_info.owner, *program_id, KickTickError::InvalidAccountData);
    require_keys_eq!(*order_info.owner, *program_id, KickTickError::InvalidAccountData);
    require_keys_eq!(*position_info.owner, *program_id, KickTickError::InvalidAccountData);
    require_keys_eq!(*vault_info.owner, *token_program.key, KickTickError::InvalidCollateralTokenProgram);

    let mut user = Account::<UserAccount>::try_from(user_info)?;
    let user_ledger_before = user.available_balance.checked_add(user.reserved_balance).ok_or(KickTickError::Overflow)?;
    let owner = user.owner;
    require!(!previous_owners.contains(&owner), KickTickError::InvalidAccountData);
    assert_pda(user_info.key, &[SEED_USER, owner.as_ref(), &[user.bump]], program_id)?;
    assert_pda(vault_info.key, &[SEED_USER_VAULT, owner.as_ref(), &[user.vault_bump]], program_id)?;

    let mut vault = Account::<TokenAccount>::try_from(vault_info)?;
    let user_vault_before = vault.amount;
    require_keys_eq!(vault.mint, expected_mint, KickTickError::InvalidTokenAccount);
    require_keys_eq!(vault.owner, *user_info.key, KickTickError::InvalidTokenAccount);
    require!(user_ledger_before <= user_vault_before, KickTickError::CollateralCustodyMismatch);

    let mut order = Account::<OrderAccount>::try_from(order_info)?;
    assert_pda(order_info.key, &[SEED_ORDER, owner.as_ref(), &order.nonce.to_le_bytes(), &[order.bump]], program_id)?;
    validate_order(&order, owner, market_key, OrderSide::Buy, outcome, price, quantity)?;

    let mut position = Account::<Position>::try_from(position_info)?;
    assert_pda(position_info.key, &[SEED_POSITION, market_key.as_ref(), owner.as_ref(), &[position.bump]], program_id)?;
    validate_position(&position, owner, market_key)?;

    let cost = exact_cost;
    require!(cost <= order.reserved_collateral, KickTickError::InsufficientBalance);
    transfer_reserved_collateral(
        &mut user,
        vault_info.clone(),
        market_vault.clone(),
        token_program.clone(),
        collateral_mint.clone(),
        owner,
        cost,
        decimals,
    )?;
    order.reserved_collateral = order.reserved_collateral.checked_sub(cost).ok_or(KickTickError::Overflow)?;
    position.shares[outcome as usize] = position.shares[outcome as usize]
        .checked_add(quantity)
        .ok_or(KickTickError::Overflow)?;
    consume_buy_order(&mut order, &mut user, &mut position, quantity)?;
    vault.reload()?;
    let user_ledger_after = user.available_balance.checked_add(user.reserved_balance).ok_or(KickTickError::Overflow)?;
    assert_user_custody_delta(user_ledger_before, user_vault_before, user_ledger_after, vault.amount, cost, false)?;

    user.exit(program_id)?;
    order.exit(program_id)?;
    position.exit(program_id)?;
    Ok((owner, cost))
}

fn assert_pda(actual: &Pubkey, seeds: &[&[u8]], program_id: &Pubkey) -> Result<()> {
    let expected = Pubkey::create_program_address(seeds, program_id)
        .map_err(|_| error!(KickTickError::InvalidAccountData))?;
    require_keys_eq!(*actual, expected, KickTickError::InvalidAccountData);
    Ok(())
}
fn validate_position<'info>(
    position: &Account<'info, Position>,
    owner: Pubkey,
    market_key: Pubkey,
) -> Result<()> {
    require!(position.owner == owner, KickTickError::Unauthorized);
    require!(
        position.market == market_key,
        KickTickError::InvalidAccountData
    );
    require!(!position.claimed, KickTickError::AlreadyClaimed);
    Ok(())
}

fn validate_merge_participant<'info>(
    participant: &MergeParticipant<'info>,
    market_key: Pubkey,
    config: &Config,
    program_id: &Pubkey,
) -> Result<()> {
    let owner = participant.owner.key();
    validate_user_vault(config, &participant.vault, participant.account.key())?;
    validate_user_custody(&participant.account, &participant.vault)?;
    assert_pda(
        &participant.position.key(),
        &[
            SEED_POSITION,
            market_key.as_ref(),
            owner.as_ref(),
            &[participant.position.bump],
        ],
        program_id,
    )?;
    assert_pda(
        &participant.order.key(),
        &[
            SEED_ORDER,
            owner.as_ref(),
            &participant.order.nonce.to_le_bytes(),
            &[participant.order.bump],
        ],
        program_id,
    )?;
    validate_position(&participant.position, owner, market_key)
}

fn transfer_reserved_collateral<'info>(
    ua: &mut Account<'info, UserAccount>,
    source: AccountInfo<'info>,
    destination: AccountInfo<'info>,
    token_program: AccountInfo<'info>,
    mint: AccountInfo<'info>,
    owner: Pubkey,
    transfer_amount: u64,
    decimals: u8,
) -> Result<()> {
    require!(
        ua.reserved_balance >= transfer_amount,
        KickTickError::InsufficientBalance
    );
    ua.reserved_balance = ua
        .reserved_balance
        .checked_sub(transfer_amount)
        .ok_or(KickTickError::Overflow)?;
    let bump = [ua.bump];
    let seeds: &[&[u8]] = &[SEED_USER, owner.as_ref(), &bump];
    crate::instructions::token::transfer_checked(token_program, source, mint, destination,
        ua.to_account_info(), transfer_amount, decimals, Some(&[seeds]))
}
fn validate_order(order: &OrderAccount, owner: Pubkey, market: Pubkey, side: OrderSide, outcome: u8, price: u16, quantity: u64) -> Result<()> {
    require!(order.owner == owner && order.market == market && order.side == side && order.outcome_index == outcome && matches!(order.status, OrderStatus::Open | OrderStatus::Partial), KickTickError::InvalidOrder);
    require!(match side {
        OrderSide::Buy => price <= order.price_bps,
        OrderSide::Sell => price >= order.price_bps,
    }, KickTickError::InvalidOrder);
    require!(order.remaining_quantity >= quantity, KickTickError::InsufficientShares);
    Ok(())
}
fn consume_buy_order(
    order: &mut OrderAccount,
    user: &mut UserAccount,
    position: &mut Position,
    quantity: u64,
) -> Result<()> {
    order.remaining_quantity = order.remaining_quantity.checked_sub(quantity).ok_or(KickTickError::Overflow)?;
    if order.remaining_quantity == 0 && order.reserved_collateral > 0 {
        let refund = order.reserved_collateral;
        user.reserved_balance = user.reserved_balance.checked_sub(refund).ok_or(KickTickError::Overflow)?;
        user.available_balance = user.available_balance.checked_add(refund).ok_or(KickTickError::Overflow)?;
        order.reserved_collateral = 0;
    }
    update_order_after_fill(order, position)
}
fn order_fill_cost(order: &OrderAccount, quantity: u64, price: u16) -> Result<u64> {
    let remaining = order.remaining_quantity.checked_sub(quantity).ok_or(KickTickError::Overflow)?;
    price_cost(order.remaining_quantity, price)?
        .checked_sub(price_cost(remaining, price)?)
        .ok_or(KickTickError::Overflow.into())
}
fn normalize_complete_set_costs(costs: &mut [u64; 2], capacities: &[u64; 2], quantity: u64) -> Result<()> {
    let total = costs[0].checked_add(costs[1]).ok_or(KickTickError::Overflow)?;
    if total < quantity {
        let remainder = quantity.checked_sub(total).ok_or(KickTickError::Overflow)?;
        let index = (0..2)
            .find(|index| capacities[*index].saturating_sub(costs[*index]) >= remainder)
            .ok_or(KickTickError::InsufficientBalance)?;
        costs[index] = costs[index].checked_add(remainder).ok_or(KickTickError::Overflow)?;
    } else if total > quantity {
        let mut excess = total.checked_sub(quantity).ok_or(KickTickError::Overflow)?;
        for index in (0..2).rev() {
            let reduction = costs[index].min(excess);
            costs[index] -= reduction;
            excess -= reduction;
        }
        require!(excess == 0, KickTickError::Overflow);
    }
    require!(costs[0] <= capacities[0] && costs[1] <= capacities[1], KickTickError::InsufficientBalance);
    Ok(())
}
fn update_order_after_fill(order: &mut OrderAccount, position: &mut Position) -> Result<()> {
    require!(
        matches!(order.status, OrderStatus::Open | OrderStatus::Partial),
        KickTickError::InvalidOrder
    );
    if order.remaining_quantity == 0 {
        position.decrement_active_orders()?;
        order.status = OrderStatus::Filled;
    } else {
        order.status = OrderStatus::Partial;
    }
    Ok(())
}
use crate::instructions::token::price_cost;

#[cfg(test)]
mod tests {
    use super::{merge_payouts, normalize_complete_set_costs, update_order_after_fill};
    use crate::state::{OrderAccount, OrderSide, OrderStatus, Position};
    use anchor_lang::prelude::Pubkey;

    fn active_order(remaining_quantity: u64, status: OrderStatus) -> OrderAccount {
        OrderAccount {
            owner: Pubkey::new_unique(),
            market: Pubkey::new_unique(),
            side: OrderSide::Buy,
            outcome_index: 0,
            price_bps: 5_000,
            quantity: 100,
            remaining_quantity,
            reserved_collateral: 0,
            nonce: 1,
            status,
            bump: 1,
        }
    }

    fn position(active_orders: u32) -> Position {
        Position {
            owner: Pubkey::new_unique(),
            market: Pubkey::new_unique(),
            shares: [0; 3],
            locked_shares: [0; 3],
            active_orders,
            claimed: false,
            bump: 1,
        }
    }

    #[test]
    fn assigns_remainder_to_available_reserve() {
        let mut costs = [39, 61];
        normalize_complete_set_costs(&mut costs, &[40, 62], 101).unwrap();
        assert_eq!(costs, [40, 61]);
    }

    #[test]
    fn removes_excess_deterministically() {
        let mut costs = [40, 62];
        normalize_complete_set_costs(&mut costs, &[40, 62], 101).unwrap();
        assert_eq!(costs, [40, 61]);
    }

    #[test]
    fn merge_rounding_assigns_surplus_to_yes() {
        assert_eq!(merge_payouts(101, 3_900, 6_000).unwrap(), [41, 60]);
        assert_eq!(merge_payouts(101, 3_900, 6_100).unwrap(), [40, 61]);
    }

    #[test]
    fn full_fill_decrements_active_orders_once() {
        let mut order = active_order(0, OrderStatus::Partial);
        let mut position = position(1);

        update_order_after_fill(&mut order, &mut position).unwrap();

        assert_eq!(order.status, OrderStatus::Filled);
        assert_eq!(position.active_orders, 0);
        assert!(update_order_after_fill(&mut order, &mut position).is_err());
        assert_eq!(position.active_orders, 0);
    }

    #[test]
    fn partial_fill_keeps_active_order_count() {
        let mut order = active_order(50, OrderStatus::Open);
        let mut position = position(1);

        update_order_after_fill(&mut order, &mut position).unwrap();

        assert_eq!(order.status, OrderStatus::Partial);
        assert_eq!(position.active_orders, 1);
    }
}
