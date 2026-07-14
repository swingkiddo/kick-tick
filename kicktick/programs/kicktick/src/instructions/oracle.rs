use anchor_lang::prelude::*;
use anchor_lang::solana_program;

use crate::constants::*;
use crate::errors::KickTickError;
use crate::instructions::market::resolve_pending;
use crate::state::*;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct ScoreStat {
    pub key: u32,
    pub value: i32,
    pub period: i32,
}
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct ProofNode {
    pub hash: [u8; 32],
    pub is_right_sibling: bool,
}
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct StatTerm {
    pub stat_to_prove: ScoreStat,
    pub event_stat_root: [u8; 32],
    pub stat_proof: Vec<ProofNode>,
}
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct ScoresUpdateStats {
    pub update_count: i32,
    pub min_timestamp: i64,
    pub max_timestamp: i64,
}
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct ScoresBatchSummary {
    pub fixture_id: i64,
    pub update_stats: ScoresUpdateStats,
    pub events_sub_tree_root: [u8; 32],
}
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq)]
pub enum Comparison {
    GreaterThan,
    LessThan,
    EqualTo,
}
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct TraderPredicate {
    pub threshold: i32,
    pub comparison: Comparison,
}
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq)]
pub enum BinaryExpression {
    Add,
    Subtract,
}
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct ValidateStatArgs {
    pub ts: i64,
    pub fixture_summary: ScoresBatchSummary,
    pub fixture_proof: Vec<ProofNode>,
    pub main_tree_proof: Vec<ProofNode>,
    pub predicate: TraderPredicate,
    pub stat_a: StatTerm,
    pub stat_b: Option<StatTerm>,
    pub op: Option<BinaryExpression>,
}

#[derive(Accounts)]
pub struct ResolveMarketWithProof<'info> {
    pub relayer: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump, constraint = config.relayer == relayer.key() @ KickTickError::UnauthorizedRelayer)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SEED_MARKET, &market.fixture_id.to_le_bytes(), &[market.market_type as u8], &market.market_seq.to_le_bytes()], bump = market.bump)]
    pub market: Account<'info, Market>,
    /// CHECK: the timestamp-bound PDA and owner are validated from Config below.
    #[account(owner = config.txoracle_program_id @ KickTickError::InvalidAccountData)]
    pub daily_scores_merkle_roots: UncheckedAccount<'info>,
    /// CHECK: validated against the config and invoked below.
    #[account(address = config.txoracle_program_id @ KickTickError::InvalidAccountData, executable)]
    pub txoracle_program: UncheckedAccount<'info>,
}

pub fn resolve_market_with_proof_handler(
    ctx: Context<ResolveMarketWithProof>,
    args: ValidateStatArgs,
) -> Result<()> {
    let market = &ctx.accounts.market;
    require!(
        Market::requires_oracle(market.market_type),
        KickTickError::OffchainResolutionRequired
    );
    require!(
        market.status == MarketStatus::Locked,
        KickTickError::MarketNotLocked
    );
    require!(
        args.fixture_summary.fixture_id == market.fixture_id,
        KickTickError::InvalidFixtureId
    );
    require!(
        args.ts == args.fixture_summary.update_stats.min_timestamp,
        KickTickError::InvalidAccountData
    );
    require!(
        args.fixture_summary.update_stats.min_timestamp <= args.fixture_summary.update_stats.max_timestamp,
        KickTickError::InvalidAccountData
    );
    let expected_roots = daily_scores_roots_pda(&ctx.accounts.config.txoracle_program_id, args.ts)?;
    require_keys_eq!(
        ctx.accounts.daily_scores_merkle_roots.key(),
        expected_roots,
        KickTickError::InvalidAccountData
    );
    require!(
        args.predicate.comparison == Comparison::GreaterThan,
        KickTickError::InvalidAccountData
    );
    let (first_key, second_key, expected_period) = expected_stat_model(market.market_type)?;
    require!(
        market.params.period == expected_period,
        KickTickError::InvalidAccountData
    );
    require!(
        args.stat_a.stat_to_prove.period == expected_period,
        KickTickError::InvalidAccountData
    );
    require!(
        args.stat_a.stat_to_prove.key == first_key,
        KickTickError::StatKeyMappingNotFound
    );
    require!(
        args.stat_a.stat_to_prove.value >= market.params.baseline_a,
        KickTickError::InvalidAccountData
    );
    let stat_b = args
        .stat_b
        .as_ref()
        .ok_or(KickTickError::InvalidAccountData)?;
    require!(
        stat_b.stat_to_prove.period == expected_period,
        KickTickError::InvalidAccountData
    );
    require!(
        stat_b.stat_to_prove.key == second_key,
        KickTickError::StatKeyMappingNotFound
    );
    require!(
        stat_b.stat_to_prove.value >= market.params.baseline_b,
        KickTickError::InvalidAccountData
    );
    require!(
        stat_b.event_stat_root == args.stat_a.event_stat_root,
        KickTickError::InvalidAccountData
    );

    let winner = if market.outcome_count == 2 {
        require!(
            args.op.as_ref() == Some(&BinaryExpression::Add),
            KickTickError::InvalidAccountData
        );
        let combined_baseline = market
            .params
            .baseline_a
            .checked_add(market.params.baseline_b)
            .ok_or(KickTickError::Overflow)?;
        require!(
            args.predicate.threshold == combined_baseline,
            KickTickError::InvalidAccountData
        );
        if invoke_validate_stat(
            ctx.accounts.daily_scores_merkle_roots.to_account_info(),
            ctx.accounts.txoracle_program.to_account_info(),
            &args,
        )? {
            0
        } else {
            1
        }
    } else {
        require!(args.op.is_none(), KickTickError::InvalidAccountData);
        require!(
            args.predicate.threshold == market.params.baseline_a,
            KickTickError::InvalidAccountData
        );
        let mut primary_args = args.clone();
        primary_args.stat_b = None;
        primary_args.op = None;
        let primary_matches = invoke_validate_stat(
            ctx.accounts.daily_scores_merkle_roots.to_account_info(),
            ctx.accounts.txoracle_program.to_account_info(),
            &primary_args,
        )?;
        let mut secondary_args = args.clone();
        secondary_args.stat_a = stat_b.clone();
        secondary_args.stat_b = None;
        secondary_args.op = None;
        secondary_args.predicate.threshold = market.params.baseline_b;
        let secondary_matches = invoke_validate_stat(
            ctx.accounts.daily_scores_merkle_roots.to_account_info(),
            ctx.accounts.txoracle_program.to_account_info(),
            &secondary_args,
        )?;
        ternary_winner(primary_matches, secondary_matches)?
    };
    resolve_pending(
        &mut ctx.accounts.market,
        winner,
        Clock::get()?.unix_timestamp,
    )
}

fn ternary_winner(primary_matches: bool, secondary_matches: bool) -> Result<u8> {
    match (primary_matches, secondary_matches) {
        (true, false) => Ok(0),
        (false, true) => Ok(1),
        (false, false) => Ok(2),
        (true, true) => Err(KickTickError::InvalidAccountData.into()),
    }
}

fn expected_stat_model(market_type: MarketType) -> Result<(u32, u32, i32)> {
    match market_type {
        MarketType::NextGoalSide | MarketType::GoalInWindow => {
            Ok((STATKEY_P1_GOALS, STATKEY_P2_GOALS, PERIOD_TOTAL))
        }
        MarketType::NextCorner | MarketType::CornerInWindow => {
            Ok((STATKEY_P1_CORNERS, STATKEY_P2_CORNERS, PERIOD_TOTAL))
        }
        MarketType::NextYellowCard | MarketType::YellowCardInWindow => {
            Ok((STATKEY_P1_YC, STATKEY_P2_YC, PERIOD_TOTAL))
        }
        MarketType::RedCardInMatch => Ok((STATKEY_P1_RC, STATKEY_P2_RC, PERIOD_TOTAL)),
        MarketType::PenaltyShootoutShot => Ok((STATKEY_P1_PE, STATKEY_P2_PE, PERIOD_PE)),
        _ => Err(KickTickError::MarketTypeNotSupported.into()),
    }
}

fn daily_scores_roots_pda(txoracle_program_id: &Pubkey, proof_timestamp: i64) -> Result<Pubkey> {
    require!(proof_timestamp >= 0, KickTickError::InvalidAccountData);
    let epoch_day = proof_timestamp
        .checked_div(MILLISECONDS_PER_DAY)
        .ok_or(KickTickError::Overflow)?;
    let epoch_day =
        u16::try_from(epoch_day).map_err(|_| KickTickError::InvalidAccountData)?;
    Ok(Pubkey::find_program_address(
        &[SEED_DAILY_SCORES_ROOTS, &epoch_day.to_le_bytes()],
        txoracle_program_id,
    )
    .0)
}

fn invoke_validate_stat<'a>(
    daily_scores_merkle_roots: AccountInfo<'a>,
    txoracle_program: AccountInfo<'a>,
    args: &ValidateStatArgs,
) -> Result<bool> {
    let data = build_validate_stat_ix(args)?;
    let ix = solana_program::instruction::Instruction {
        program_id: txoracle_program.key(),
        accounts: vec![solana_program::instruction::AccountMeta::new_readonly(
            daily_scores_merkle_roots.key(),
            false,
        )],
        data,
    };
    solana_program::program::invoke(
        &ix,
        &[daily_scores_merkle_roots, txoracle_program.clone()],
    )
    .map_err(|_| KickTickError::CpiFailed)?;
    decode_predicate_return(
        txoracle_program.key(),
        solana_program::program::get_return_data(),
    )
}

fn decode_predicate_return(
    expected_program_id: Pubkey,
    return_data: Option<(Pubkey, Vec<u8>)>,
) -> Result<bool> {
    let (return_program_id, data) = return_data.ok_or(KickTickError::CpiFailed)?;
    require_keys_eq!(return_program_id, expected_program_id, KickTickError::CpiFailed);
    borsh::from_slice::<bool>(&data).map_err(|_| KickTickError::CpiFailed.into())
}
fn build_validate_stat_ix(args: &ValidateStatArgs) -> Result<Vec<u8>> {
    let mut data = Vec::with_capacity(512);
    data.extend_from_slice(&VALIDATE_STAT_DISCRIMINATOR);
    data.extend_from_slice(&borsh::to_vec(args).map_err(|_| KickTickError::CpiFailed)?);
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_true_and_false_predicate_return_values() {
        let program_id = Pubkey::new_unique();
        assert!(decode_predicate_return(program_id, Some((program_id, vec![1]))).unwrap());
        assert!(!decode_predicate_return(program_id, Some((program_id, vec![0]))).unwrap());
    }

    #[test]
    fn rejects_missing_malformed_and_foreign_return_data() {
        let program_id = Pubkey::new_unique();
        assert!(decode_predicate_return(program_id, None).is_err());
        assert!(decode_predicate_return(program_id, Some((program_id, vec![]))).is_err());
        assert!(decode_predicate_return(program_id, Some((program_id, vec![2]))).is_err());
        assert!(decode_predicate_return(program_id, Some((program_id, vec![1, 0]))).is_err());
        assert!(decode_predicate_return(
            program_id,
            Some((Pubkey::new_unique(), vec![1])),
        )
        .is_err());
    }

    #[test]
    fn canonical_models_use_total_and_current_penalty_shootout_keys() {
        assert_eq!(
            expected_stat_model(MarketType::NextGoalSide).unwrap(),
            (STATKEY_P1_GOALS, STATKEY_P2_GOALS, PERIOD_TOTAL),
        );
        assert_eq!(
            expected_stat_model(MarketType::PenaltyShootoutShot).unwrap(),
            (6001, 6002, PERIOD_PE),
        );
    }

    #[test]
    fn false_predicates_select_only_the_defined_ternary_branches() {
        assert_eq!(ternary_winner(true, false).unwrap(), 0);
        assert_eq!(ternary_winner(false, true).unwrap(), 1);
        assert_eq!(ternary_winner(false, false).unwrap(), 2);
        assert!(ternary_winner(true, true).is_err());
    }

    #[test]
    fn daily_roots_pda_is_bound_to_oracle_and_proof_day() {
        let program_id = Pubkey::new_unique();
        let timestamp = 20_000_i64 * MILLISECONDS_PER_DAY + 1234;
        let expected = Pubkey::find_program_address(
            &[SEED_DAILY_SCORES_ROOTS, &20_000_u16.to_le_bytes()],
            &program_id,
        )
        .0;
        assert_eq!(daily_scores_roots_pda(&program_id, timestamp).unwrap(), expected);
        assert!(daily_scores_roots_pda(&program_id, -1).is_err());
    }
}
