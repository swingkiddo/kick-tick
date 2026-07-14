---
id: program-invariants
type: specification
title: "Security and Accounting Invariants"
service: program
depends_on:
  - program-architecture
  - program-instructions
related_to:
  - program-constants
  - relayer-settlement
  - integration-data-flow
tags: [security, accounting, invariants, clob, oracle, testing]
status: active
---

# KickTick — Security and Accounting Invariants

This specification defines the properties that must hold for every accepted
state transition. It describes the target hardened behavior. Where the current
devnet/MVP code does not yet enforce a property, that gap is called out
explicitly; documentation of an invariant is not evidence that it is already
implemented.

All collateral and share quantities below are integer base units. `S` denotes
the price scale of 10,000 basis points. Arithmetic must use checked operations.
A failed instruction is atomic: it changes no account or token balance.

## Verification identifiers

The identifiers in this document are stable names for future unit,
model-based, and integration scenarios. A test may add a descriptive suffix,
for example `KT-INV-ORDER-001_expiry_boundary`, but must retain the identifier.

## Collateral and order invariants

### KT-INV-CUSTODY-001 — User ledger is backed by UserVault

For every `UserAccount`:

```text
available_balance + reserved_balance <= UserVault.amount
```

The inequality is intentional: direct unsolicited token transfers may make the
vault larger than the program ledger. They must not increase spendable or
reserved collateral.

Allowed transition: depositing 100 base units increases both `UserVault.amount`
and `available_balance` by 100. Reserving 40 for a BUY order moves 40 from
available to reserved without changing the vault.

Forbidden transition: crediting available balance before or without a
successful token transfer, or withdrawing an amount that leaves the ledger
larger than the vault.

Required verification: assert the inequality after deposit, withdrawal, order
creation, partial/full fill, cancellation, expiry, split, merge, and claim.

Current enforcement: `validate_user_custody` is the shared precondition for
every user-collateral path. Deposit, withdrawal, split, user `merge`,
`settle_merge`, complete-set fills, share trades, and claims also assert the
exact ledger/vault delta after the token transfer. Unsolicited vault surplus
remains uncredited and cannot be spent.

### KT-INV-ORDER-001 — Every BUY reserve has one exact owner and obligation

For an active BUY order, `reserved_collateral` is the exact portion of the
owner's `reserved_balance` attributed to that order. Across the owner's active
BUY orders:

```text
sum(order.reserved_collateral) == UserAccount.reserved_balance
```

The stored reserve must cover every remaining fill permitted by the signed
limit price, including deterministic rounding. At creation:

```text
reserved_collateral = ceil(quantity * price_bps / S)
```

Each confirmed partial fill subtracts exactly the collateral transferred for
that fill from both the order reserve and user reserved balance. A terminal
order has zero reserve; unused reserve returns only to the owner's available
balance.

Allowed transition: a price-improved partial fill consumes its exact payment;
the unused amount stays attributed to the same order until another fill or a
terminal transition releases it.

Forbidden transition: charging more than the stored reserve, releasing reserve
while a retryable fill may still settle, counting one reserve for two orders, or
closing an order with non-zero `reserved_collateral`.

Required verification: cover creation rounding, multiple partial fills,
price improvement, complete-set remainder assignment, full fill, owner
cancellation, market-terminal cleanup, failed settlement, and retry/recovery.

Current enforcement: orders store and consume an explicit reserve. Global
reserve-to-order reconciliation and all recovery races still require coverage.

### KT-INV-SHARE-001 — Locked shares never exceed owned shares

For every Position and supported outcome:

```text
0 <= locked_shares[outcome] <= shares[outcome]
```

Only an active SELL order may account for locked shares. Creating the order
locks its quantity; a confirmed fill consumes the same quantity from both
fields; owner cancellation or market-terminal cleanup removes the remaining
lock without changing owned shares.

Allowed transition: a Position with 80 shares and 30 locked shares creates
another SELL for 20, resulting in 50 locked shares.

Forbidden transition: locking 51 additional shares, merging or transferring
locked shares, or releasing the lock twice.

Required verification: assert the bound after SELL creation, partial/full fill,
owner cancellation, market-terminal cleanup, merge, claim, and failed
transactions.

Current enforcement: individual order paths use checked arithmetic and compare
available shares, but randomized cross-path verification is still required.

### KT-INV-ORDER-002 — Position lifetime covers every active order

For each Position, the `active_orders` counter equals the number of its `Open`
or `Partial` Order PDAs. `Filled` and `Cancelled` orders are not active.

```text
Position may be claimed or closed only when active_orders == 0
```

The counter increments once after successful order creation and decrements once
on the first active-to-terminal transition. Failed and repeated cleanup cannot
change it.

Allowed transition: cancel the final active order, reduce `active_orders` from
one to zero, then claim and later close the Position.

Forbidden transition: claim or close a Position that is still needed to unlock
SELL shares or release BUY-order state.

Required verification: cover BUY and SELL orders, multiple orders, full fills,
owner cancellation, permissionless terminal cleanup, repeated cleanup, losing
zero-payout positions, and transaction rollback.

Current enforcement: order creation increments the checked counter; full fills,
owner cancellation, and permissionless market-terminal cleanup decrement it
only after validating an active order status. Counter failure aborts the entire
Solana transaction. Claim and Position cleanup both require the counter and
supported-outcome locked shares to be zero.

## Complete-set and market solvency invariants

### KT-INV-SET-001 — Complete sets conserve outcome shares

Creating a complete set of quantity `q` increases every supported outcome's
aggregate shares by exactly `q` and moves exactly `q` collateral base units
into the MarketVault:

```text
for every outcome i: delta(total_shares[i]) = q
delta(Market.collateral) = q
delta(MarketVault.amount) = q
```

Merging a complete set applies the exact inverse. Direct share trades change
ownership but not aggregate shares or `Market.collateral`.

Allowed transition: binary MINT of 101 creates 101 YES and 101 NO shares and
adds exactly 101 collateral, even when participant price rounding differs.

Forbidden transition: creating unequal outcome quantities, crediting shares
before collateral transfer, burning only one outcome during MERGE, or changing
market collateral during a direct share trade.

Required verification: cover split, MINT, direct trade, MERGE, rounding,
partial order fills, binary markets, and any future generalized N-outcome path.

Current enforcement: binary split, user `merge`, `settle_merge`, and
complete-set settlement implement these deltas. `settle_merge` validates two
distinct participants with complementary active SELL orders, then burns equal
locked YES and NO quantities while reducing collateral by that quantity.
Ternary complete-set trading is not supported.

### KT-INV-MARKET-001 — Accounted market collateral is vault-backed

At all times:

```text
Market.collateral <= MarketVault.amount
```

`Market.collateral` is the authoritative remaining payout liability created by
complete sets. Direct unsolicited deposits may increase `MarketVault.amount`
but never `Market.collateral`, shares, or claims.

Allowed transition: a third party transfers one token unit directly to the
vault; the vault exceeds accounted collateral by one and user liabilities do
not change.

Forbidden transition: increasing `Market.collateral` without a successful
transfer, paying a claim that makes collateral negative, or treating an
unsolicited deposit as a new complete set.

Required verification: assert the inequality after split/MINT, merge, claims,
void payouts, unsolicited transfers, terminal dust sweep, and vault close.

Terminal cleanup may transfer the unaccounted surplus only after
`open_positions == 0`; `close_market_vault` performs that sweep and closes the
vault atomically. Unsolicited transfers therefore cannot block cleanup.

Current enforcement: `validate_market_liability` is the shared precondition
for split, user `merge`, `settle_merge`, complete-set settlement, claim,
terminal dust sweep, and market-vault close. Liability-changing operations assert exact
`Market.collateral` and `MarketVault.amount` deltas. Terminal cleanup separately
asserts that the full vault balance, including unaccounted surplus, was
transferred while the remaining liability and vault balance both became zero.
Custody and liability failures use distinct program errors.

### KT-INV-CLAIM-001 — Claims cannot exceed complete-set backing

Resolved and voided payouts may distribute no more than the remaining
`Market.collateral`. A successful payout decreases `Market.collateral` and
`MarketVault.amount` by exactly the amount credited to the claimant's
UserVault and available balance.

For a resolved market, only winning-outcome shares pay one collateral base unit
per share. For a voided market, each per-outcome calculation rounds down; any
remainder is protocol dust and is unavailable until all positions are finalized.

Allowed transition: a claim for 25 winning shares transfers 25 and reduces the
accounted liability by 25.

Forbidden transition: paying losing shares, paying the same Position twice,
using unsolicited vault tokens to enlarge a payout, or sweeping dust while a
Position retains a claim right.

Required verification: cover multiple holders, winner/loser order, repeat
claims, zero payout, odd void quantities, maximum rounding remainder,
unsolicited deposits, and terminal sweep.

Current enforcement: claims require zero active orders and zero locked shares,
subtract payouts with checked arithmetic, assert the exact liability/vault and
user-ledger/vault deltas, and mark the Position claimed without closing it.
Zero-payout positions follow the same one-shot claim lifecycle. Terminal dust
is swept only after all positions are finalized, including unsolicited surplus.

## Sequencing and lifecycle invariants

### KT-INV-FILL-001 — A fill sequence is accepted at most once

`Market.fill_sequence` is the next expected sequence. A settlement is accepted
only when `fill_seq == Market.fill_sequence`; the same atomic transaction
applies every fill delta and increments the field exactly once.

Allowed transition: market sequence 7 accepts fill 7 and commits sequence 8.
A retry then observes sequence 8 and reconciles fill 7 as already applied.

Forbidden transition: accepting fill 6 or 8 while 7 is expected, incrementing
without all settlement deltas, applying two live fills with sequence 7, or
releasing reservations while an ambiguous fill 7 can still confirm.

Required verification: cover duplicate submission, transaction failure,
ambiguous signature status, restart during `SUBMITTED`, retryable failure,
per-market serialization, and sequence overflow.

Current enforcement: the program checks and increments `fill_sequence`.
End-to-end ambiguous-transaction reconciliation remains required.

### KT-INV-LIFECYCLE-001 — Non-open markets accept no fills

Only `Open` markets before `expires_at` may accept new orders, fills, split, or
merge operations. `Locked`, `Resolved`, and `Voided` markets reject them. The
target resolution transition is atomic:

```text
Open -> Locked -> Resolved
  |        |
  +--------+-> Voided
```

`Resolved` and `Voided` are terminal and cannot return to an earlier state.
Order cleanup remains available after leaving `Open` because it releases
existing owner resources rather than creating a new fill.

Allowed transition: lock the market, reject a pending fill, clean its orders,
then resolve it.

Forbidden transition: settle a fill after lock or deadline, reopen a terminal
market, or resolve without first locking.

Required verification: test every fill type and CTF operation at the deadline
boundary and in every non-open status, plus cleanup after lock and resolution.

Direct resolution is terminal: proof-backed and trusted off-chain resolution
move a Locked market to Resolved atomically. The relayer's off-chain path is a
documented trust boundary.

## Oracle resolution invariant

### KT-INV-ORACLE-001 — Resolution uses the determining TxLINE record

An oracle-backed outcome must be calculated from the TxLINE score state selected
for that specific market:

- an event-driven market uses the exact sequence of its determining Goal,
  Corner, Card, or other supported event;
- a timeout/window market uses the recorded proof-ready sequence at its fixed
  deadline boundary, never an arbitrary later/latest record;
- both participant stat proofs belong to the same fixture summary and period;
- the event participant agrees with the proven delta from the market-specific
  baseline;
- missing, contradictory, or ambiguous deltas block resolution;
- replaying the same determining record cannot resolve the market twice.

For example, if participant 1 scores at sequence N and participant 2 scores at
N+1, resolving `NextGoalSide` with the proof for N must select participant 1,
including when both participants had non-zero goal baselines at market opening.
Using the later N+1 state for that resolution is forbidden.

Allowed transition: persist determining sequence N, validate both participant
stats from its fixture summary, confirm only participant 1 increased from the
captured baseline, and resolve participant 1.

Forbidden transition: replace N with latest sequence N+1 after a retry, combine
participant proofs from different summaries, or resolve when the event target
contradicts the proven stat delta.

TxOracle proof integrity and sequence selection are distinct guarantees. The
CPI must validate stat membership through the TxOracle Merkle roots. The
relayer must durably persist the requested settlement sequence and reuse it
across retry/restart. If the TxOracle proof interface cannot authenticate the
sequence on-chain, exact-sequence selection remains an explicit configured-
relayer trust boundary; storing an unauthenticated sequence in `Market` would
not strengthen the compromised-relayer model.

Required verification: `KT-INV-ORACLE-001` covers zero/non-zero baselines,
participant 1 and 2 events, event N followed by opposing event N+1, timeout,
same-sequence replay, score adjustment/VAR policy, contradictory target
participant, proof retry equivalence, and restart cursor durability.

Current enforcement: the program binds fixture, period, stat keys, comparison,
and baselines before TxOracle CPI. Exact-sequence semantics, target-participant
validation, and durable boundary selection require the Phase 3 verification
and relayer changes.

## Threat models

### Trusted relayer

The trusted-relayer model assumes the configured key follows the matching,
proof-selection, and lifecycle rules but may crash, retry, lose connectivity,
or submit transactions whose final status is initially ambiguous.

Even under this model, the program must independently enforce signed order
terms, expiry, reserves, share ownership, fill sequence, market status, token
account constraints, and payout solvency. Availability failures must be
recoverable from durable state, and objectively terminal order cleanup must not
depend on the relayer remaining online.

### Compromised relayer

The compromised-relayer model assumes the configured key is malicious. The
program must prevent it from:

- spending more collateral or shares than an owner's active signed order permits;
- filling an expired order or a non-open market;
- replaying or skipping the accepted on-chain fill sequence;
- directing released reserves, shares, payouts, or account rent to itself;
- creating unbacked complete sets or claims;
- bypassing TxOracle Merkle proof validation for oracle-backed markets.

The current product intentionally cannot prevent a compromised relayer from
censoring orders or resolution. `PenaltyShot` and `VARCheck` outcomes are also
trusted off-chain resolutions. Exact event-sequence selection is protected
against a compromised relayer only if the TxOracle CPI data authenticates that
sequence on-chain; otherwise it remains part of the documented trust boundary.

Admin-key compromise, oracle-program compromise, SPL Token program compromise,
and validator consensus failure are separate operational/system threat models.
They are not converted into program guarantees by these invariants.

## Required verification matrix

| Identifier | Primary verification level | Planned coverage |
|---|---|---|
| `KT-INV-CUSTODY-001` | Model + integration | Phase 2.1, 2.4, 7.1 |
| `KT-INV-ORDER-001` | Unit + model + recovery | Phase 1, 2.1, 7.1 |
| `KT-INV-SHARE-001` | Model + integration | Phase 1, 2.1, 5, 7.1 |
| `KT-INV-ORDER-002` | Integration | Phase 1.2-1.5, 7.1 |
| `KT-INV-SET-001` | Unit + model + integration | Phase 2.1, 5, 7.1 |
| `KT-INV-MARKET-001` | Model + integration | Phase 2.2-2.4, 7.1 |
| `KT-INV-CLAIM-001` | Model + integration | Phase 1.3, 2.1-2.3, 7.1 |
| `KT-INV-FILL-001` | Integration + recovery | Phase 2.1, 5, 7.1 |
| `KT-INV-LIFECYCLE-001` | Integration | Phase 1, 4, 7.1 |
| `KT-INV-ORACLE-001` | TxLINE fixture + integration | Phase 3, 7.1 |
