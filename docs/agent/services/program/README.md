---
id: program-readme
type: overview
title: "Anchor Program Overview"
service: program
depends_on: []
related_to:
  - program-architecture
  - program-instructions
  - program-constants
  - program-resolution-predicates
tags: [program, overview, PDA]
---

# Anchor Program Overview

## Purpose

Sub-minute prediction markets on Solana. Proof-backed markets resolve through
CPI to the TxOracle program, while `PenaltyShot` and `VARCheck` use trusted
configured-relayer resolution. Users trade USDC-denominated shares on real-time
soccer events through CLOB markets with on-chain Merkle proof verification.

## Key Concepts

### USDC collateral
User collateral, CLOB settlement, and payouts use the configured SPL USDC mint.
The mint, decimals, and token program are captured in `Config`; user and market
vaults are SPL token accounts.

### PDA Types
| PDA | Seeds | Purpose |
|-----|-------|---------|
| Config | `["config"]` | Global config, admin, oracle program ID, relayer |
| Match_ | `["match", fixture_id]` | Match metadata and lifecycle compatibility fields |
| Market | `["market", fixture_id, market_type, market_seq]` | Tradable market state, expiry, resolution |
| Position | `["position", market, owner]` | User position per market |
| OrderAccount | `["order", owner, nonce]` | Wallet order terms and exact remaining reserve |
| UserAccount / UserVault | `["user", owner]` / `["user_vault", owner]` | Wallet collateral bookkeeping and custody |
| MarketVault | `["market_vault", market]` | Market collateral and complete-set funds |

Full details: `program/ARCHITECTURE.md`

### Instructions

| Instruction | Purpose |
|---|---|
| `init_config` / `set_relayer` | Bootstrap and rotate global authority |
| `init_match` | Create fixture metadata and match vault |
| `init_user` / `deposit` / `withdraw` | Manage user collateral |
| `init_market` / `lock_market` | Create and freeze a market when its outcome is known or its deadline expires |
| `create_order` / `cancel_order` | Reserve collateral or shares for a wallet order and release them on owner cancellation |
| `cleanup_order` | Permissionlessly releases active orders after lock or at the exact market deadline |
| `close_filled_order` | Permissionlessly closes a zero-balance Filled Order PDA to its owner |
| `resolve_market_with_proof` / `_v3` | Resolve through explicit TxOracle V2 compatibility or V3 multiproof CPI |
| `resolve_market_offchain` | Resolve trusted off-chain market types |
| `void_market` | Void an Open or Locked market |
| `settle_complete_set` | Create a binary complete set for a fill |
| `settle_share_trade` | Transfer shares between buyer and seller |
| `settle_merge` | Settle complementary binary SELL orders by merging their locked shares |
| `split` / `merge` | Convert exact collateral to/from binary YES+NO complete sets |
| `claim` | Pay winning/voided shares to a user |
| `cleanup_position` / `close_market_vault` | Reclaim terminal account rent |

### Settlement Models

- **On-chain:** `resolve_market_with_proof_v3` → CPI
  `txoracle::validate_stat_v3` with one two-participant multiproof. V2 remains
  an explicit rollout path until devnet CU and transaction-size verification
  is handed to Task 7.2.
- **Off-chain:** `resolve_market_offchain` → relayer sets outcome for PenaltyShot and VARCheck.
- **Resolution:** proof-backed and trusted off-chain resolution finalize a Locked market atomically.
- **Locking:** A market is open for trading while its outcome is uncertain. The
  relayer should lock it immediately when an event makes the outcome
  determinable; after the deadline, any caller may perform the timeout lock.
- **CLOB trading:** The relayer matches signed orders off-chain and submits
  complete-set, share-trade, or complementary SELL merge fills through the
  relayer-authorized instructions.
- **Exact reserves:** BUY orders store a ceil-based `reserved_collateral` value;
  fills, owner cancellation, and market-terminal cleanup consume or release
  that stored amount exactly.
- **Binary CTF scope:** split, merge, order creation, and CLOB settlement support
  binary YES/NO markets only in this release.
- **Payout:** `claim` → one-shot winning or voided share payout from the MarketVault to the UserVault after all order locks are released; the claimed Position remains on-chain.
- **Cleanup:** `cleanup_position` closes a claimed, fully released Position to its owner; `close_market_vault` clears the finished market vault.

The canonical baseline, stat-key, period, participant, outcome, timeout, and
TxLINE sequence rules for every public market type are defined in
`program/PREDICATES.md`. Service-specific documentation must not redefine
those predicates.

### Market Types

**On-chain (CPI validate_stat_v3, with explicit V2 rollout compatibility):**
- NextGoalSide, GoalInWindow, NextCorner, CornerInWindow
- NextYellowCard, YellowCardInWindow, RedCardInMatch, PenaltyShootoutShot

**Off-chain (relayer sets outcome):**
- PenaltyShot, VARCheck

## File Structure

```
kicktick/programs/kicktick/src/
├── lib.rs — module router
├── constants.rs — seeds, limits, StatKeys, CPI discriminator
├── errors.rs — error codes
├── state/
│   ├── config.rs — Config PDA
│   ├── match_.rs — Match_ PDA
│   ├── market.rs — Market PDA, MarketType, MarketStatus, MarketParams
│   ├── position.rs — Position PDA with outcome shares
│   ├── user_account.rs — UserAccount PDA
└── instructions/
    ├── mod.rs — re-exports
    ├── init_config.rs
    ├── init_match.rs
    ├── market.rs — market lifecycle and relayer authority
    ├── user.rs — user account, deposit, withdraw
    ├── order.rs — wallet order reservation, cancellation, and cleanup
    ├── trade.rs — complete-set and share-trade settlement
    ├── ctf.rs — public binary split and merge
    ├── oracle.rs — proof settlement
    ├── redeem.rs — claim, cleanup, vault close
    └── token.rs — SPL token transfers and price-cost math
```

## Tests

- Test files: `kicktick/tests/kicktick.ts`, `kicktick/tests/market.ts`,
  `kicktick/tests/standalone-validator.ts`
- Flows cover Config/user collateral, market lifecycle, order reservation and
  release, CLOB complete-set settlement, share trades, split/merge, voiding,
  cleanup, and error conditions.
- Run through the repository's Docker workflow; do not use host-side Anchor
  commands as the operational path.

## Related Docs

- `program/ARCHITECTURE.md` — full PDA account model
- `program/PREDICATES.md` — canonical sequence-bound resolution predicates
- `program/INVARIANTS.md` — security, accounting, lifecycle, and oracle invariants
- `program/MIGRATION.md` — accepted fresh-deployment and account-layout strategy
- `program/BUILD.md` — build, test, debug
- `program/DEPLOY.md` — deploy to devnet/mainnet
- `operations/TROUBLESHOOTING.md` — error codes and fixes
