use crate::constants::MAX_OUTCOMES;
use anchor_lang::prelude::*;

#[account]
pub struct Position {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub shares: [u64; MAX_OUTCOMES],
    pub locked_shares: [u64; MAX_OUTCOMES],
    pub active_orders: u32,
    pub claimed: bool,
    pub bump: u8,
}

impl Position {
    pub const LEN: usize = 8 + 32 + 32 + (8 * MAX_OUTCOMES) + (8 * MAX_OUTCOMES) + 4 + 1 + 1;

    pub fn init_if_needed(&mut self, owner: Pubkey, market: Pubkey, bump: u8) {
        if self.owner == Pubkey::default() {
            self.owner = owner;
            self.market = market;
            self.shares = [0; MAX_OUTCOMES];
            self.locked_shares = [0; MAX_OUTCOMES];
            self.active_orders = 0;
            self.claimed = false;
            self.bump = bump;
        }
    }

    pub fn increment_active_orders(&mut self) -> Result<()> {
        self.active_orders = self
            .active_orders
            .checked_add(1)
            .ok_or(crate::errors::KickTickError::Overflow)?;
        Ok(())
    }

    pub fn decrement_active_orders(&mut self) -> Result<()> {
        self.active_orders = self
            .active_orders
            .checked_sub(1)
            .ok_or(crate::errors::KickTickError::Overflow)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::Position;
    use anchor_lang::prelude::Pubkey;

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
    fn position_layout_includes_active_order_counter() {
        assert_eq!(Position::LEN, 126);
    }

    #[test]
    fn active_order_counter_rejects_overflow_and_underflow() {
        assert!(position(u32::MAX).increment_active_orders().is_err());
        assert!(position(0).decrement_active_orders().is_err());
    }
}
