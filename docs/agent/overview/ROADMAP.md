---
id: overview-roadmap
type: roadmap
title: "Security and CLOB Parity Roadmap"
service: overview
depends_on: [overview-project, overview-architecture]
related_to: [program-architecture, program-instructions, relayer-architecture, relayer-settlement]
tags: [roadmap, security, accounting, clob, migration]
status: active
---

# KickTick — Security and CLOB Parity Roadmap

This roadmap describes the remaining work from the repository state on
July 14, 2026. KickTick has a working devnet/MVP In-play Micro Prediction
Market stack: the Anchor program, durable SQLite/WebSocket relayer, and
Vite/React frontend are implemented. The gaps below prevent treating the
current deployment as safe for real funds or as feature-complete CLOB parity.

This is a status and dependency map, not a security audit or a duplicate task
specification. The detailed Task 0.1-7.5 changes, tests, acceptance criteria,
and atomic commits are maintained separately in `plan.md`. A phase may be
marked complete only after its implementation-plan exit criteria are verified
in code and tests.

## Delivery order and dependencies

```text
Phase 0  Specification and account migration decision
  -> Phase 1  Order lifecycle and fund safety
  -> Phase 2  Accounting integrity and terminal cleanup
  -> Phase 3  Oracle sequence correctness and resolution hardening
  -> Phase 4  Resolution lifecycle simplification
  -> Phase 5  CLOB settlement parity
  -> Phase 6  Operations, economics, and observability
  -> Phase 7  Verification and release
```

Phases 1-4 are ordered security dependencies and must not be bypassed for a
real-funds deployment. Phase 5 depends on the accounting model established in
Phases 1-2. Phase 6 may be developed in parallel only where it does not change
account layouts or settlement semantics. Phase 7 verifies all preceding gates.

## Gap register

### Required before real funds

| ID | Severity | Gap in the current code | Required outcome | Phase |
|---|---|---|---|---|
| RF-01 | Critical | `OrderAccount` duplicates the linked Market deadline with its own `expires_at`, creating two execution boundaries and expiry-specific protocol, persistence, cleanup, and UI state. | Remove per-order expiry and accept fills only while `Market.status == Open` and `now < Market.expires_at` in every settlement path. Retain short TTLs only for signed cancellation/auth envelopes. | 1 |
| RF-02 | Critical | `Position` does not track active orders, so position claim/cleanup can invalidate the account needed to release collateral or shares; claim also lacks an explicit zero-`locked_shares` guard. | Count active orders, require zero active orders and zero locked shares before claim, keep Position alive through claim, and close it separately. | 1 |
| RF-03 | Critical | Unfilled-order cleanup is split between expiry and post-lock instructions, requires the configured relayer, and may send rent to that relayer. Filled orders have no dedicated cleanup. | Replace expiry cleanup with permissionless market-terminal cleanup after lock/deadline, return exact reserves/share locks and rent only to the owner, and durably reconcile cleanup before resolution. | 1 |
| RF-04 | Critical | Accounting conservation is covered by scenario tests, not a model that checks invariants after arbitrary transitions. | Add model/property tests for collateral, reserves, shares, fills, claims, and cleanup. | 2 |
| RF-05 | Critical | Per-position void rounding and unsolicited token transfers can leave a non-zero MarketVault that cannot be closed. | Define dust/surplus ownership and a safe terminal sweep without weakening accounted collateral. | 2 |
| RF-06 | Important | The relayer must select the exact determining TxLINE sequence for event-driven markets and a fixed boundary sequence for timeout/window markets; that selection is not yet fully verified and durable. | Verify TxLINE exact-sequence semantics, validate event participant against proven deltas, persist the chosen cursor, and document the trust boundary if TxOracle cannot authenticate sequence on-chain. | 3 |
| RF-07 | Important | The program retains an unused `finality_delay`, `ResolvedPending`, and a separate permissionless confirmation step even though the selected product lifecycle is immediate resolution. | Resolve atomically from `Locked` to `Resolved`; remove pending confirmation from program, relayer recovery, WebSocket, and frontend. | 4 |
| RF-08 | Important | The relayer still classifies some ambiguous transaction outcomes by error text and lacks full signature/on-chain reconciliation before release or retry. | Reconcile signature status and on-chain `fill_sequence`; stop intake for an unresolved market head. | 3, 7 |

### Required for CLOB parity

| ID | Severity | Gap in the current code | Required outcome | Phase |
|---|---|---|---|---|
| CP-01 | Important | The program supports complete-set minting and direct share trades, but not atomic collateral redemption from complementary SELL orders. | Add a solvent two-seller MERGE settlement path and matching support. | 5 |
| CP-02 | Important | Settlement handles one maker pair at a time. | Add a bounded, deterministic multi-maker batch with atomic price protection and recoverable sequencing. | 5 |
| CP-03 | Important | Several market types have three outcomes, while order creation, split/merge, and settlement are binary-only. | Generalize complete sets or explicitly remove ternary markets from the tradable product surface. | 5 |
| CP-04 | Important | SQLite is the primary execution history and the program emits no complete exchange-level event stream. | Emit lifecycle/order/fill/claim events and support independent recovery/indexing. | 6 |
| CP-05 | Important | Matcher selection and durable recovery need broader state-machine coverage under competing and partially filled orders. | Verify compatible complete-set search, price-time priority, sequence-head serialization, cancellation races, and restart recovery. | 5, 7 |

### Post-MVP

| ID | Priority | Gap | Required outcome | Phase |
|---|---|---|---|---|
| PM-01 | Post-MVP | No protocol fee model or maximum fee guard. | Specify fee ownership, rounding, limits, and withdrawal. | 6 |
| PM-02 | Post-MVP | Single admin and relayer keys are operational concentration points. | Add an admin multisig, two-step rotation, and separate matcher, resolver, and guardian roles. | 6 |
| PM-03 | Post-MVP | Settlement/account count and compute limits are not benchmarked for batches. | Measure compute, transaction size, priority fee, and account limits before raising batch bounds. | 7 |
| PM-04 | Optional | One canonical SPL USDC mint is supported. | Add a collateral adapter only if multiple underlying mints become a product requirement. | Later |
| PM-05 | Post-MVP | Program initialization hardcodes devnet collateral and oracle addresses. | Move network values to validated deployment inputs and record the effective configuration. | 6 |
| PM-06 | Post-MVP | Trading, market creation, and trusted resolution have no scoped emergency pause. | Add independent pause domains while preserving safe withdrawals and finalized claims. | 6 |

## Nearest release scope

The implementation plan defines the minimum release slice as:

1. all of Phase 0 and Phase 1;
2. Tasks 2.1-2.3 for accounting, void dust, and unsolicited vault balances;
3. all of Phase 3 and Phase 4;
4. Tasks 5.1-5.2 for program and relayer MERGE parity;
5. Tasks 7.1 and 7.3 for security regressions and required program validation.

Multi-maker batching, generalized ternary trading, fees, and a pUSD-like
collateral wrapper are outside this minimum slice. The wrapper is not planned
while KickTick uses one canonical SPL USDC mint.

## Phase gates

### Phase 0 — Specification and migration foundation (complete)

Scope:

- synchronize this roadmap with the detailed implementation plan and maintain the gap register;
- formally document security/accounting invariants and map each to a stable test identifier;
- choose fresh deployment or in-place migration for `OrderAccount`, `Position`, `Market`, and `Config`, including account versions, lengths, decoder changes, rollback, and old-IDL isolation;
- freeze the direct `Open -> Locked -> Resolved` lifecycle before changing account layouts.

Acceptance gate: every invariant has an allowed and forbidden transition, the
migration decision includes exact serialized lengths and every decoder, and no
subsequent phase has an unresolved account-layout dependency.

### Phase 1 — Order lifecycle and fund safety (in progress)

Scope: remove per-order expiry from the program, signed-order protocol,
persistence, relayer matching, and frontend; use the linked Market status and
deadline as the only execution boundary; track active orders; prevent claim or
position cleanup while orders or locked shares remain; make market-terminal
cleanup permissionless, owner-safe, and durable; add cleanup for filled orders.

Acceptance gate: no order fills after market lock or at/after the market
deadline; all active-to-terminal transitions update the counter exactly once;
claim requires zero active orders and zero locked shares; BUY reserves and the
remaining SELL locks are fully releasable after terminal cleanup; relayer
restarts and ambiguous fills cannot cause double release or permanent lock; and
account rent always returns to the original owner.

### Phase 2 — Accounting integrity and terminal cleanup (blocked by Phase 1)

Scope: model-based accounting tests, void rounding policy, unsolicited vault
transfer handling, and explicit custody assertions.

Acceptance gate: randomized valid action sequences preserve user-vault,
reserve, locked-share, complete-set, Market collateral, and claim solvency
invariants; every terminal vault has a deterministic close path.

### Phase 3 — Oracle sequence correctness and resolution hardening (blocked by Phase 2)

Scope: specify sequence-bound predicates per market type; verify that TxLINE
proofs requested for sequence N authenticate state at N and exclude N+1; cover
non-zero `NextGoalSide` baselines; validate trigger participant against proven
stat deltas; persist the exact settlement cursor across retry and restart; add
on-chain sequence binding only when TxOracle can authenticate it.

Acceptance gate: event-driven resolution uses the exact determining sequence,
timeout/window resolution uses its fixed boundary sequence, contradictory or
ambiguous participant deltas are blocked, and reconnect cannot replace the
durable cursor with a newer proof. If CPI cannot authenticate sequence, the
configured relayer dependency is explicitly retained as a trust boundary.

### Phase 4 — Resolution lifecycle simplification (blocked by Phase 3)

Scope: remove `ResolvedPending`, `confirm_market`, and semantic use of
`finality_delay`; make proof-backed and trusted off-chain resolution atomically
transition `Locked -> Resolved`; delete CONFIRM actions and pending-finality UI;
document configured-relayer trust for `PenaltyShot` and `VARCheck`.

Acceptance gate: successful resolution is immediately terminal, claim remains
restricted to `Resolved`, void is allowed only from `Open` or `Locked`, recovery
contains no confirmation work, and the absence of a challenge delay is recorded
as an explicit product decision.

### Phase 5 — CLOB settlement parity (blocked by Phases 2 and 4)

Scope: two-seller MERGE, MERGE matching, bounded multi-maker settlement and
recovery, and an explicit supported-product decision for ternary markets.

Acceptance gate: every supported fill type conserves collateral and shares,
honors signed prices and quantities atomically, has one replay-safe sequence,
and recovers deterministically after an ambiguous submission or restart.

### Phase 6 — Operations, economics, and observability (blocked by layout decisions)

Scope: program events and event-based recovery, emergency pause, matcher,
resolver, and guardian roles, protocol fees, and removal of devnet-only
initialization constants.

Acceptance gate: operators can pause the affected path without moving user
funds, role changes are safe and observable, fees conserve collateral, and a
deployment cannot silently select the wrong mint, program, cluster, or IDL.

### Phase 7 — Verification and release (blocked by all release-scoped phases)

Scope: end-to-end security regressions, Solana resource measurements, required
program validation, fresh devnet deployment, smoke tests, and documentation
synchronization.

Acceptance gate: Docker-script builds and tests pass; required program
validation reports no unresolved issue; the deployment uses the intended new
program ID and matching IDL; all real-funds gaps are closed or block release.

## Target market lifecycle

```text
Open -> Locked -> Resolved
  |        |
  +--------+-> Voided
```

- `Open`: orders may be created and fills may settle only before the single `Market.expires_at` boundary.
- `Locked`: no new order or fill is accepted; active orders remain cleanable.
- `Resolved`: a successful proof-backed or permitted trusted off-chain resolution atomically selects the winner; positions may claim once active orders and all locked shares are zero.
- `Voided`: configured refund accounting applies; active orders must still be cleaned before positions and the vault close.

`Resolved` and `Voided` are terminal. No terminal market may accept a fill or
return to an earlier state.

## Documentation follow-up register

The following documents still contain stale descriptions and must be corrected
in their owning implementation phase rather than used as current-state truth:

| Document | Stale content | Cleanup owner |
|---|---|---|
| `integration/DEPENDENCIES.md` | Describes Next.js/React 18, old relayer placeholder modules, planned WebSocket, and TxOracle CPI as Phase 1. | Phase 0 documentation cleanup |
| `operations/STRUCTURE.md` | Points to the wrong old roadmap path and describes the removed Next.js tree and obsolete root scripts/files. | Phase 0 documentation cleanup |
| `services/program/ARCHITECTURE.md` and `CONSTANTS.md` | Require exact OrderAccount/Position version and LEN updates after removal of per-order expiry and addition of active-order tracking. | Phase 1 |
| `services/program/INSTRUCTIONS.md` | Describes per-order expiry, `expire_order`, relayer-only cleanup, and the current `ResolvedPending`/confirmation lifecycle; update with the Phase 1 and Phase 4 implementations. | Phases 1 and 4 |
| `services/program/INVARIANTS.md`, `services/program/README.md`, and `CLOB.md` | Still describe stored order expiry and expiry-driven reserve release; replace it with the single Market deadline and market-terminal cleanup semantics. | Phase 1 |
| `services/relayer/API.md`, `services/relayer/ARCHITECTURE.md`, and `services/relayer/README.md` | Signed-order and durable-cleanup descriptions must remove per-order expiry while retaining cancellation/auth message TTLs. | Phase 1 |
| `services/relayer/SETTLEMENT.md` | Correctly records current immediate confirmation and reconciliation limitations; update after market-terminal cleanup, direct resolution, and cursor hardening ship. | Phases 1, 3-4 |

The current service summaries in `services/program/README.md`,
`services/relayer/README.md`, and `services/frontend/README.md` are the preferred
starting points until the registered cleanup is complete.
