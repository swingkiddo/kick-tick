---
id: program-build
type: howto
title: "Build & Test"
service: program
depends_on:
  - program-readme
related_to:
  - program-instructions
  - program-deploy
  - operations-workflows
tags: [build, test, debug]
---

# Build & Test

## Build

Builds are performed through the repository scripts:

```bash
./scripts/build.sh contracts
```

The contracts image contains the Anchor toolchain. Use the contracts container
for interactive diagnostics when needed.

### Update Program ID

When rotating the program keypair, keep the declared and client-facing program
ID aligned in these locations:

| File | Field |
|------|-------|
| `kicktick/programs/kicktick/src/lib.rs` | `declare_id!("...")` |
| `kicktick/Anchor.toml` | `[programs.localnet]` and `[programs.devnet]` |
| `relayer/config/constants.json` | `kicktickProgramId` default |
| relayer environment | `KICKTICK_PROGRAM_ID`, when overridden |
| frontend environment / `scripts/run.sh` | `VITE_KICKTICK_PROGRAM_ID` |

---

## Deploy

See [DEPLOY.md](./DEPLOY.md) for deployment instructions.

---

## Test

Run every test suite through the repository test wrapper. Do not run Anchor,
Mocha, a validator, or the E2E harness directly on the host.

```bash
./scripts/test.sh contracts
./scripts/test.sh relayer
./scripts/test.sh e2e
./scripts/test.sh all
```

`contracts` builds the contracts image, starts the disposable contracts
container, and runs its existing `npm test` suite there. `relayer` builds the
test-runner image and runs the relayer-only suite in it. `e2e` builds
`kicktick-tests:dev` from the contracts toolchain and runs the validator,
local TxLINE mock, production relayer, and E2E Mocha suite in one Docker
container. `all` runs those suites in that order.

### E2E session lifecycle

An E2E session owns its complete local environment:

1. `AnchorEnvironment` creates deterministic test identities, starts one
   owned `solana-test-validator` with a temporary ledger, deploys the existing
   KickTick artifact, and initializes Config with the test collateral mint.
2. `MockTxLineServer` starts on an ephemeral loopback port using an immutable
   scenario from `tests/fixtures/txline/`.
3. `RelayerManager` starts the ordinary relayer entrypoint with local RPC,
   temporary SQLite, the mock URL, and `TEST_MODE=false`.
4. Tests exercise real account, WebSocket, SQLite, and transaction paths.
   Teardown stops the relayer, mock, and validator and removes their temporary
   database, ledger, and files.

The managers are idempotently stoppable and retain bounded logs to make a
startup or readiness failure diagnosable. A relayer restart with
`preserveDatabase: true` restarts only the relayer; the validator and TxLINE
mock remain in the same session.

### Mocked TxLINE boundary

E2E tests replace only the external TxLINE REST/SSE boundary. The local mock
requires the test bearer token and API-token header, returns fixture and score
snapshots/updates from scenario JSON, provides the score stream with heartbeat
and reconnect behavior, and exposes prepared proof responses. It does not
replace the relayer's market lifecycle, CLOB, SQLite recovery, Anchor client,
or Solana transactions. TxOracle CPI proof resolution is outside this E2E
harness until a local TxOracle program fixture is available.

### Test coverage

- `tests/kicktick.ts` covers Config, user accounts, deposits, and withdrawals.
- `tests/market.ts` covers market initialization, locking, off-chain resolution,
  confirmation, voiding, and lifecycle errors.
- `tests/standalone-validator.ts` covers 20-wallet deposits, complete-set
  binary settlement, share trades, positions, volume, and fill sequence. Run it
  explicitly with `npm run test:standalone` inside the contracts container; it
  is excluded from the default `npm test` command.
- `tests/accounting-model.ts` covers randomized ledger, vault, order, share,
  claim, and terminal transitions. It also transfers unsolicited collateral
  directly into user and market vaults and verifies that the surplus is never
  credited to a user ledger or `Market.collateral`.

### Adding Tests for New Market Types

- Create a unique fixture ID and market sequence.
- Use `initMarket` with the desired `MarketType` and `MarketParams`.
- Use complete-set or share-trade settlement for CLOB behavior.
- Resolve with an oracle proof or `resolveMarketOffchain` as appropriate.
- Assert Market status, winner, shares, collateral, volume, and fill sequence.

---

## Debug

### Common Error Codes

| Code | Name | Likely Cause | Fix |
|------|------|-------------|-----|
| 6003 | `InvalidFixtureId` | fixture_id <= 0 | Pass positive fixture_id |
| 6004 | `InvalidDuration` | deadline is zero or negative | Pass a positive deadline |
| — | `MarketNotOpen` | market status is not Open | Check `market.status` before locking or trading |
| — | `MarketNotLocked` | market is not Locked | Lock before resolution |
| — | `MarketStillTrading` | permissionless order cleanup was requested before lock/deadline | Wait for lock or `Market.expires_at` |
| — | `MarketNotResolved` | resolution state is missing | Resolve before confirmation or cleanup |
| — | `UnauthorizedRelayer` | signer is not Config relayer | Check Config.relayer |
| — | `InvalidFillSequence` | fill is not next in sequence | Reconcile on-chain market state |
| 6007 | `ZeroAmount` | amount = 0 | Pass amount > 0 |
| — | `InvalidOutcomeIndex` | outcome index is outside market range | Use `0..outcome_count` |
| — | `BinaryMarketOnly` | order, split, merge, or complete set targets a ternary market | Use a binary YES/NO market |
| — | `InvalidPrice` | price is outside 100..=9,900 bps or off tick | Use a 100-bps price tick |
| — | `QuantityTooSmall` | order quantity is below 100 base units | Increase the share quantity |
| — | `OrderNotOpen` | cancellation/cleanup targets a terminal order | Reconcile the Order PDA and local state |
| — | `AlreadyClaimed` | position was already claimed | Check `position.claimed` |
| — | `PositionHasActiveOrders` | claim/cleanup targets a Position with an Open or Partial order | Cancel or finish every order first |
| — | `PositionHasLockedShares` | claim/cleanup found unreleased SELL shares | Reconcile and release the locking order first |
| — | `PositionNotClaimed` | cleanup was requested before claim | Claim the terminal Position first, including a zero-payout loser |
| — | `InsufficientBalance` | user collateral is unavailable | Deposit or wait for a release |
| — | `InsufficientShares` | SELL or merge exceeds unlocked shares | Reduce quantity or cancel locking orders |

### Debug Commands

Run Solana CLI diagnostics inside the contracts container started by
`./scripts/run.sh contracts`:

```bash
# Check account data
solana account <PDA> --output json --url devnet

# Get transaction logs
solana confirm -v <TX_SIGNATURE> --url devnet

# Check program logs
solana logs --url devnet
```

### CPI Debug

For `resolve_market_with_proof` CPI failures:
- Verify txoracle program exists on devnet: `solana program show 6pW64gN1s2uqjHkn1unFeEjAwJkPGHoppGvS715wyP2J --url devnet`
- Check proof accounts match txoracle PDA seeds
- Run the CPI spike inside the relayer container when debugging TxOracle integration.

---

## Add New Instruction

Follow existing pattern in `instructions/`:

```rust
// 1. Define accounts struct in instructions/<name>.rs
#[derive(Accounts)]
pub struct MyNewInstruction<'info> { ... }

// 2. Add handler
pub fn handler(ctx: Context<...>, ...) -> Result<()> { ... }

// 3. Re-export in instructions/mod.rs
pub mod my_new;
pub use my_new::*;

// 4. Wire in lib.rs program function
pub fn my_new(ctx: Context<MyNewInstruction>, ...) -> Result<()> {
    instructions::my_new::handler(ctx, ...)
}
```

---

## Add New Market Type

Current types in `state/market.rs`:

```rust
// On-chain (CPI validate_stat)
NextGoalSide, GoalInWindow, NextCorner, CornerInWindow,
NextYellowCard, YellowCardInWindow, RedCardInMatch, PenaltyShootoutShot

// Off-chain (relayer sets outcome)
PenaltyShot, VARCheck
```

To add:
1. Add a variant to `MarketType` in `state/market.rs`.
2. Update `Market::outcome_count_for` and `requires_oracle`.
3. Add the stat/predicate mapping in `instructions/oracle.rs` if it is
   oracle-backed.
4. Update the relayer market definitions/triggers.
5. Add coverage to `tests/market.ts` and settlement coverage if needed.
