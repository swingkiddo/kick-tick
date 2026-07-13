use anchor_lang::prelude::*;
use crate::{constants::*, errors::KickTickError, state::*};

#[derive(Accounts)]
#[instruction(side: OrderSide, outcome_index: u8, price_bps: u16, quantity: u64, nonce: u64)]
pub struct CreateOrder<'info> {
    #[account(mut)] pub owner: Signer<'info>,
    #[account(mut, seeds = [SEED_USER, owner.key().as_ref()], bump = user_account.bump, constraint = user_account.owner == owner.key() @ KickTickError::Unauthorized)]
    pub user_account: Account<'info, UserAccount>,
    #[account(mut, seeds = [SEED_MARKET, &market.fixture_id.to_le_bytes(), &[market.market_type as u8], &market.market_seq.to_le_bytes()], bump = market.bump)]
    pub market: Account<'info, Market>,
    #[account(init, payer = owner, space = OrderAccount::LEN, seeds = [SEED_ORDER, owner.key().as_ref(), &nonce.to_le_bytes()], bump)]
    pub order: Account<'info, OrderAccount>,
    #[account(init_if_needed, payer = owner, space = Position::LEN, seeds = [SEED_POSITION, market.key().as_ref(), owner.key().as_ref()], bump)]
    pub position: Account<'info, Position>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelOrder<'info> {
    #[account(mut)] pub owner: Signer<'info>,
    #[account(mut, seeds = [SEED_USER, owner.key().as_ref()], bump = user_account.bump, constraint = user_account.owner == owner.key() @ KickTickError::Unauthorized)]
    pub user_account: Box<Account<'info, UserAccount>>,
    #[account(mut, close = owner, seeds = [SEED_ORDER, owner.key().as_ref(), &order.nonce.to_le_bytes()], bump = order.bump, constraint = order.owner == owner.key() @ KickTickError::Unauthorized)]
    pub order: Box<Account<'info, OrderAccount>>,
    #[account(mut, seeds = [SEED_MARKET, &market.fixture_id.to_le_bytes(), &[market.market_type as u8], &market.market_seq.to_le_bytes()], bump = market.bump, constraint = order.market == market.key() @ KickTickError::InvalidOrder)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [SEED_POSITION, market.key().as_ref(), owner.key().as_ref()], bump = position.bump, constraint = position.owner == owner.key() @ KickTickError::Unauthorized)]
    pub position: Box<Account<'info, Position>>,
}

#[derive(Accounts)]
pub struct CleanupOrder<'info> {
    pub caller: Signer<'info>,
    /// CHECK: constrained to order.owner and only receives the closed order account rent.
    #[account(mut, address = order.owner @ KickTickError::InvalidOrder)] pub owner: UncheckedAccount<'info>,
    #[account(mut, seeds = [SEED_USER, order.owner.as_ref()], bump = user_account.bump, constraint = user_account.owner == order.owner @ KickTickError::InvalidOrder)]
    pub user_account: Box<Account<'info, UserAccount>>,
    #[account(mut, close = owner, seeds = [SEED_ORDER, order.owner.as_ref(), &order.nonce.to_le_bytes()], bump = order.bump)]
    pub order: Box<Account<'info, OrderAccount>>,
    #[account(seeds = [SEED_MARKET, &market.fixture_id.to_le_bytes(), &[market.market_type as u8], &market.market_seq.to_le_bytes()], bump = market.bump, constraint = order.market == market.key() @ KickTickError::InvalidOrder)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [SEED_POSITION, market.key().as_ref(), order.owner.as_ref()], bump = position.bump,
        constraint = position.owner == order.owner @ KickTickError::InvalidOrder,
        constraint = position.market == market.key() @ KickTickError::InvalidOrder)]
    pub position: Box<Account<'info, Position>>,
}

#[derive(Accounts)]
pub struct CloseFilledOrder<'info> {
    pub caller: Signer<'info>,
    /// CHECK: constrained to order.owner and only receives the closed order account rent.
    #[account(mut, address = order.owner @ KickTickError::InvalidOrder)] pub owner: UncheckedAccount<'info>,
    #[account(mut, close = owner, seeds = [SEED_ORDER, order.owner.as_ref(), &order.nonce.to_le_bytes()], bump = order.bump)]
    pub order: Box<Account<'info, OrderAccount>>,
}

fn release(order: &OrderAccount, user: &mut UserAccount, position: &mut Position) -> Result<()> {
    let remaining = order.remaining_quantity;
    match order.side {
        OrderSide::Buy => {
            let amount = order.reserved_collateral;
            user.reserved_balance = user.reserved_balance.checked_sub(amount).ok_or(KickTickError::Overflow)?;
            user.available_balance = user.available_balance.checked_add(amount).ok_or(KickTickError::Overflow)?;
        }
        OrderSide::Sell => {
            let i = order.outcome_index as usize;
            position.locked_shares[i] = position.locked_shares[i].checked_sub(remaining).ok_or(KickTickError::Overflow)?;
        }
    }
    Ok(())
}

pub fn create_order_handler(ctx: Context<CreateOrder>, side: OrderSide, outcome_index: u8, price_bps: u16, quantity: u64, nonce: u64) -> Result<()> {
    require!(ctx.accounts.market.status == MarketStatus::Open, KickTickError::MarketNotOpen);
    require!(Clock::get()?.unix_timestamp < ctx.accounts.market.expires_at, KickTickError::DeadlinePassed);
    require!(ctx.accounts.market.outcome_count == 2, KickTickError::BinaryMarketOnly);
    require!(outcome_index < ctx.accounts.market.outcome_count, KickTickError::InvalidOutcomeIndex);
    require!((MIN_PRICE_BPS..=MAX_PRICE_BPS).contains(&price_bps) && price_bps % PRICE_TICK_BPS == 0, KickTickError::InvalidPrice);
    require!(quantity >= MIN_TRADE_QUANTITY, KickTickError::QuantityTooSmall);
    if ctx.accounts.position.owner == Pubkey::default() {
        ctx.accounts.position.init_if_needed(ctx.accounts.owner.key(), ctx.accounts.market.key(), ctx.bumps.position);
        ctx.accounts.market.open_positions = ctx.accounts.market.open_positions.checked_add(1).ok_or(KickTickError::Overflow)?;
    }
    require!(ctx.accounts.position.owner == ctx.accounts.owner.key() && ctx.accounts.position.market == ctx.accounts.market.key(), KickTickError::InvalidAccountData);
    let order = &mut ctx.accounts.order;
    let reserved_collateral = if side == OrderSide::Buy { crate::instructions::token::price_cost_ceil(quantity, price_bps)? } else { 0 };
    order.set_inner(OrderAccount { owner: ctx.accounts.owner.key(), market: ctx.accounts.market.key(), side, outcome_index, price_bps, quantity, remaining_quantity: quantity, reserved_collateral, nonce, status: OrderStatus::Open, bump: ctx.bumps.order });
    match side {
        OrderSide::Buy => {
            let amount = reserved_collateral;
            require!(ctx.accounts.user_account.available_balance >= amount, KickTickError::InsufficientBalance);
            ctx.accounts.user_account.available_balance -= amount;
            ctx.accounts.user_account.reserved_balance = ctx.accounts.user_account.reserved_balance.checked_add(amount).ok_or(KickTickError::Overflow)?;
        }
        OrderSide::Sell => {
            let i = outcome_index as usize;
            let available = ctx.accounts.position.shares[i].checked_sub(ctx.accounts.position.locked_shares[i]).ok_or(KickTickError::Overflow)?;
            require!(available >= quantity, KickTickError::InsufficientShares);
            ctx.accounts.position.locked_shares[i] = ctx.accounts.position.locked_shares[i].checked_add(quantity).ok_or(KickTickError::Overflow)?;
        }
    }
    ctx.accounts.position.increment_active_orders()?;
    Ok(())
}

pub fn cancel_order_handler(ctx: Context<CancelOrder>) -> Result<()> {
    require!(matches!(ctx.accounts.order.status, OrderStatus::Open | OrderStatus::Partial), KickTickError::OrderNotOpen);
    release(&ctx.accounts.order, &mut ctx.accounts.user_account, &mut ctx.accounts.position)?;
    ctx.accounts.position.decrement_active_orders()?;
    ctx.accounts.order.status = OrderStatus::Cancelled;
    Ok(())
}

pub fn cleanup_order_handler(ctx: Context<CleanupOrder>) -> Result<()> {
    require!(
        market_allows_terminal_cleanup(
            ctx.accounts.market.status,
            ctx.accounts.market.expires_at,
            Clock::get()?.unix_timestamp,
        ),
        KickTickError::MarketStillTrading
    );
    require!(matches!(ctx.accounts.order.status, OrderStatus::Open | OrderStatus::Partial), KickTickError::OrderNotOpen);
    release(&ctx.accounts.order, &mut ctx.accounts.user_account, &mut ctx.accounts.position)?;
    ctx.accounts.position.decrement_active_orders()?;
    ctx.accounts.order.status = OrderStatus::Cancelled;
    Ok(())
}

pub fn close_filled_order_handler(ctx: Context<CloseFilledOrder>) -> Result<()> {
    validate_filled_order(&ctx.accounts.order)
}

fn validate_filled_order(order: &OrderAccount) -> Result<()> {
    require!(order.status == OrderStatus::Filled, KickTickError::OrderNotFilled);
    require!(order.remaining_quantity == 0, KickTickError::OrderHasRemainingQuantity);
    require!(order.reserved_collateral == 0, KickTickError::OrderHasReservedCollateral);
    Ok(())
}

fn market_allows_terminal_cleanup(status: MarketStatus, expires_at: i64, now: i64) -> bool {
    status != MarketStatus::Open || now >= expires_at
}

#[cfg(test)]
mod tests {
    use super::{market_allows_terminal_cleanup, release, validate_filled_order};
    use crate::state::{MarketStatus, OrderAccount, OrderSide, OrderStatus, Position, UserAccount};
    use anchor_lang::prelude::Pubkey;

    fn order(side: OrderSide, remaining_quantity: u64, reserved_collateral: u64) -> OrderAccount {
        OrderAccount {
            owner: Pubkey::new_unique(),
            market: Pubkey::new_unique(),
            side,
            outcome_index: 0,
            price_bps: 5_000,
            quantity: 100,
            remaining_quantity,
            reserved_collateral,
            nonce: 1,
            status: OrderStatus::Partial,
            bump: 1,
        }
    }

    fn user(reserved_balance: u64, available_balance: u64) -> UserAccount {
        UserAccount {
            owner: Pubkey::new_unique(),
            available_balance,
            reserved_balance,
            vault_bump: 1,
            bump: 1,
        }
    }

    fn position(shares: [u64; 3], locked_shares: [u64; 3]) -> Position {
        Position {
            owner: Pubkey::new_unique(),
            market: Pubkey::new_unique(),
            shares,
            locked_shares,
            active_orders: 1,
            claimed: false,
            bump: 1,
        }
    }

    #[test]
    fn terminal_cleanup_rejects_open_market_before_deadline() {
        assert!(!market_allows_terminal_cleanup(MarketStatus::Open, 100, 99));
    }

    #[test]
    fn terminal_cleanup_accepts_exact_deadline_and_every_non_open_status() {
        assert!(market_allows_terminal_cleanup(MarketStatus::Open, 100, 100));
        for status in [
            MarketStatus::Locked,
            MarketStatus::ResolvedPending,
            MarketStatus::Resolved,
            MarketStatus::Voided,
        ] {
            assert!(market_allows_terminal_cleanup(status, 100, 99));
        }
    }

    #[test]
    fn buy_cleanup_releases_exact_stored_reserve_to_owner_balance() {
        let mut user = user(37, 11);
        let mut position = position([0; 3], [0; 3]);
        release(&order(OrderSide::Buy, 60, 37), &mut user, &mut position).unwrap();
        assert_eq!(user.reserved_balance, 0);
        assert_eq!(user.available_balance, 48);
    }

    #[test]
    fn partial_sell_cleanup_only_releases_remaining_share_lock() {
        let mut user = user(0, 0);
        let mut position = position([100, 0, 0], [60, 0, 0]);
        release(&order(OrderSide::Sell, 60, 0), &mut user, &mut position).unwrap();
        assert_eq!(position.shares, [100, 0, 0]);
        assert_eq!(position.locked_shares, [0, 0, 0]);
    }

    #[test]
    fn filled_order_cleanup_requires_zero_quantity_and_reserve() {
        let mut filled = order(OrderSide::Buy, 0, 0);
        filled.status = OrderStatus::Filled;
        assert!(validate_filled_order(&filled).is_ok());

        filled.remaining_quantity = 1;
        assert!(validate_filled_order(&filled).is_err());
        filled.remaining_quantity = 0;
        filled.reserved_collateral = 1;
        assert!(validate_filled_order(&filled).is_err());
    }

    #[test]
    fn filled_order_cleanup_rejects_every_other_status() {
        for status in [OrderStatus::Open, OrderStatus::Partial, OrderStatus::Cancelled] {
            let mut candidate = order(OrderSide::Buy, 0, 0);
            candidate.status = status;
            assert!(validate_filled_order(&candidate).is_err());
        }
    }
}
