use anchor_lang::prelude::*;

#[account]
pub struct Config {
    pub admin: Pubkey,
    pub relayer: Pubkey,
    pub txoracle_program_id: Pubkey,
    pub daily_scores_merkle_roots: Pubkey,
    /// Retained for compatibility with the Config PDA already initialized on devnet.
    pub finality_delay: i64,
    pub min_liquidity: u64,
    pub collateral_mint: Pubkey,
    pub collateral_decimals: u8,
    pub collateral_token_program: Pubkey,
    pub bump: u8,
    /// Owner of the configured collateral token account that receives terminal void dust.
    pub dust_recipient: Pubkey,
}

impl Config {
    pub const LEN: usize = 8 + 32 + 32 + 32 + 32 + 8 + 8 + 32 + 1 + 32 + 1 + 32;
}
