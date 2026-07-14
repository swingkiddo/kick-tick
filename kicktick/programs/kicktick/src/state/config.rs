use anchor_lang::prelude::*;

#[account]
pub struct Config {
    pub admin: Pubkey,
    pub relayer: Pubkey,
    pub txoracle_program_id: Pubkey,
    pub daily_scores_merkle_roots: Pubkey,
    pub min_liquidity: u64,
    pub collateral_mint: Pubkey,
    pub collateral_decimals: u8,
    pub collateral_token_program: Pubkey,
    pub bump: u8,
    /// Owner of the configured collateral token account that receives terminal dust.
    pub dust_recipient: Pubkey,
}

impl Config {
    pub const LEN: usize = 8 + (6 * 32) + 8 + 1 + 1 + 32;

    pub fn is_compatible(&self, account_len: usize) -> bool {
        account_len == Self::LEN
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use anchor_lang::AccountSerialize;

    fn config() -> Config {
        Config {
            admin: Pubkey::new_unique(),
            relayer: Pubkey::new_unique(),
            txoracle_program_id: Pubkey::new_unique(),
            daily_scores_merkle_roots: Pubkey::new_unique(),
            min_liquidity: 10_000_000,
            collateral_mint: Pubkey::new_unique(),
            collateral_decimals: 6,
            collateral_token_program: Pubkey::new_unique(),
            bump: 255,
            dust_recipient: Pubkey::new_unique(),
        }
    }

    #[test]
    fn serialized_config_matches_migration_layout() {
        let config = config();
        let mut serialized = Vec::new();
        config.try_serialize(&mut serialized).unwrap();

        assert_eq!(Config::LEN, 242);
        assert_eq!(serialized.len(), Config::LEN);
        assert!(config.is_compatible(serialized.len()));
    }

    #[test]
    fn stale_config_layout_is_incompatible() {
        let config = config();
        assert!(!config.is_compatible(250));
    }
}
