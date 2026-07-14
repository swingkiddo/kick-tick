---
id: relayer-settlement
type: reference
title: "Proof Gathering & Settlement Crank"
service: relayer
depends_on:
  - relayer-architecture
  - relayer-triggers
related_to:
  - program-instructions
  - integration-data-flow
  - program-resolution-predicates
tags: [settlement, proof, crank, CPI, transaction]
---

# Proof Gathering & Settlement Crank

`../program/PREDICATES.md` is the single source of truth for baseline,
stat-key, period, participant, outcome, timeout, and sequence semantics. The
settlement pipeline below must transport and enforce that contract without
inventing a service-local mapping.

This document covers the transition from trading to market resolution. A market
is kept open while its outcome is uncertain. When an SSE event makes the
outcome determinable, the relayer stops accepting new CLOB intake, drains
already matched fills, locks the market, and only then resolves it. The same
lock-and-resolve sequence runs at the deadline when no determining event was
observed.

## 1) CLOB fill settlement

```
matching-engine emits MATCHED fill
  │
  ▼
FillSettlementQueue.submit(fill)
  │
  ├── serialize per market
  ├── DIRECT → anchor-client.settleClobFill(fill)
  │     └── one outcome's crossing BUY/SELL orders
  ├── MINT → anchor-client.settleMintFill(fill, orders sorted by outcome)
  │     └── complementary binary BUY orders mint YES/NO shares
  ├── MERGE → anchor-client.settleMergeFill(fill, orders sorted by outcome)
  │     └── complementary binary SELL orders burn YES/NO shares
  ├── confirmFill / markFillSubmitted
  └── durably enqueue close_filled_order for every newly Filled order
```

When a relayer restarts, it reloads `MATCHED` and `SUBMITTED` fills from SQLite, compares them to on-chain `fillSequence`, and either confirms the fill or retries the queue.

The matcher considers exactly three durable fill kinds in priority order:
`DIRECT`, then `MINT`, then `MERGE`. Every book uses best-price/time priority,
with `priority_at` and order id as deterministic tie breakers. `MINT` requires
distinct owners and complementary BUY limits whose sum is at least 10,000 bps;
the maker keeps its limit and the taker receives the residual price. `MERGE`
requires distinct owners and complementary SELL limits whose sum is at most
10,000 bps. Its durable price vector is always `[YES, NO]`, while the program
calculates payouts from the signed Order limits.

MINT and MERGE orders are expanded from SQLite into full `StoredOrder` records
and sorted by `outcome_index`. For MERGE, `accountsStrict` maps outcome 0 into
the nested `yes { owner, account, vault, position, order }` group and outcome 1
into the equivalent `no` group, regardless of which order is maker or taker.
Ternary CLOB orders are rejected before matching. BUY reserve views use the
same ceil calculation as the program, and the manual Order PDA decoder expects
the current 110-byte layout with `nonce` at byte offset 100.

SQLite migration 12 rebuilds `fills.kind` with a strict
`CHECK (kind IN ('DIRECT','MINT','MERGE'))`. Existing `COMPLETE_SET` rows become
`MINT`; fill status, transaction signature, error, timestamps, and reservation
state are preserved. New and migrated databases no longer accept or write
`COMPLETE_SET`.

`settleMintFill` calls the already-deployed Anchor IDL method
`settleCompleteSet`; this compatibility boundary is intentional. The legacy
instruction name does not appear in durable fill kinds or relayer domain APIs,
while Task 5.2 leaves Rust and IDL unchanged.

### Fill state machine

```text
MATCHED → SUBMITTED → CONFIRMED
   │          │
   │          └── UNKNOWN (signature/transport result is ambiguous)
   └───────────── FAILED_RETRYABLE / FAILED_FINAL
```

`UNKNOWN` and `SUBMITTED` at an equal on-chain sequence keep their reservation
and are not resubmitted. `MATCHED` and `FAILED_RETRYABLE` at an equal sequence
may retry. A chain sequence greater than the durable fill sequence confirms any
fill kind, including MERGE, without another transaction; a lower sequence is a
regression error. After a retry receives `InvalidFillSequence`, the relayer
reads the market sequence again before releasing anything, so a late-confirmed
MERGE is recorded as confirmed rather than failed.

After a fill is confirmed locally, each fully consumed order receives a
durable `FILLED` cleanup intent. The relayer submits `close_filled_order` and
confirms the intent only after the Order PDA is absent. On restart, absence is
treated as proof that an ambiguous cleanup landed, so the instruction is not
submitted twice and the local order remains `FILLED`.

## 2) Market resolution

```
market-trigger emits lock_market(reason) and a resolve command
  │
  ▼
crank.executeTriggerActions([...])
  │
  ├── stop new CLOB intake and drain matched fills
  ├── anchor-client.lockMarket()
  │     └── Solana tx: lock_market → Locked
  ├── reconcile MATCHED/SUBMITTED/UNKNOWN fills against Market.fill_sequence
  ├── durably enqueue every remaining Open/Partial order
  ├── anchor-client.cleanupOrder()
  │     └── Solana tx: permissionless cleanup_order → release + close to owner
  ├── confirm every Order PDA is absent before publishing CANCELLED
  │
  ├── proof-gatherer.getStatKeysForMarket(marketType)
  │     returns both canonical participant key/period pairs
  │
  ├── proof-gatherer.gatherProof(fixtureId, seq, expectedLeaves)
  │     ├── V3: GET /scores/stat-validation-v3?statKeys=A,B
  │     │     └── one stored payload with two authenticated leaves and one multiproof
  │     └── V2 rollout compatibility: GET /scores/stat-validation
  │
  ├── assemble proof args and predicate
  │
  ├── anchor-client.resolveMarketWithProof(args)
  │     └── Solana tx: resolve_market_with_proof[_v3]
  │           ├── CPI: txoracle::validate_stat_v3 (or explicit V2 compatibility)
  │           └── CU limit: 1,400,000
  │
  └── anchor-client.resolveMarketOffchain(winner)
        └── Solana tx: resolve_market_offchain
```

### Binary markets

`GoalInWindow`, `CornerInWindow`, `YellowCardInWindow`, and `RedCardInMatch`
resolve from both participant leaves: the sum of deltas from the two opening
baselines determines `Yes` or `No`. Proving only participant 1 is not
equivalent; the relayer and program therefore require both leaves and use an
`Add` predicate against the sum of the two opening baselines.

### Ternary markets

`NextGoalSide`, `NextCorner`, `NextYellowCard`, and `PenaltyShootoutShot`
resolve from both participant leaves at one selected sequence. The event's
participant and the leaf deltas determine participant 1, participant 2, or no
event/no score. An `Add` predicate alone cannot identify the winning side.

### Off-chain outcomes

| Market | Event | Outcome | Winner |
|--------|-------|---------|--------|
| PenaltyShot | Scored | outcome 0 | 0 |
| PenaltyShot | Missed | outcome 1 | 1 |
| VARCheck | Overturned | outcome 0 | 0 |
| VARCheck | Stands | outcome 1 | 1 |

## Proof Data Structure

```typescript
interface SettleProofArgsV3 {
  ts: number;
  fixtureSummary: {
    fixtureId: number;
    updateStats: { updateCount; minTimestamp; maxTimestamp };
    eventsSubTreeRoot: number[];
  };
  fixtureProof: ProofNode[];
  mainTreeProof: ProofNode[];
  eventStatRoot: number[];
  leaves: Array<{ stat: ScoreStat; statProof: ProofNode[] }>;
  multiproofHashes: ProofNode[];
  leafIndices: number[];
}
```

`leaves`, `leafIndices`, and `multiproofHashes` preserve API order and integer
values. The relayer validates their lengths, canonical participant order,
fixture summary, root, timestamp range, and exact selected sequence before
persisting the raw payload plus SHA-256 identity. Retry and restart load that
stored payload; a different response for the same fixture/sequence/stat-key
tuple is an identity violation.

## V2/V3 rollout policy

`TXORACLE_PROOF_VERSION` accepts only `v2` or `v3` and currently defaults to
`v2` until V3 devnet CPI, compute-unit, and transaction-size verification is
recorded for Task 7.2. Startup logs the selected version and states that
fallback is disabled. A malformed or cryptographically invalid V3 payload
fails the resolution attempt without requesting V2.

TxOracle V3 errors `LengthMismatch`, `InvalidMultiproof`, `MissingProofNode`,
and `InvalidProofPath` map to an invalid-proof failure. Infrastructure/CPI
failures map separately. A false predicate is a successful authenticated
evaluation and selects the defined negative/no-event outcome.

### Stat-key and period mapping

Use the one complete market matrix in `../program/PREDICATES.md`. Ordinary
markets use both participant cumulative `Total` leaves with keys `1` through
`8`; `PenaltyShootoutShot` uses PE `6001`/`6002`. The key prefix selects the
stat scope. The API-returned `ScoreStat { key, value, period }` is forwarded
unchanged; a match phase must not rewrite any authenticated field.

### Exact-sequence verification

`tests/fixtures/txline-exact-sequence.json` preserves real API responses for
fixture `18218149`, correlated with lines 153-154 of
`sse-2026-07-10T20-35-48-876Z.log`. Sequence 966 has cumulative participant
goals `1:1`, while confirmed sequence 967 has `2:1`. The fixture contains two
identical responses for sequence 966 and one for 967.

`txline-exact-sequence.test.ts` independently applies the TxOracle
SHA-256/Borsh encoding and verifies both participant paths through the same
`eventStatRoot`, fixture summary, and computed daily root for each response.
The default suite uses saved payloads. Set `TXLINE_LIVE_TEST=true` with
`TXLINE_API_TOKEN` to repeat both N requests and the N+1 request against the
TxLINE devnet endpoint.

The legacy `stat-validation` proof does **not** cryptographically bind the
requested sequence. `ScoreStat` authenticates only `key`, `value`, and
`period`; `ScoresBatchSummary` authenticates the fixture id, update count,
timestamp range, and event subtree root. The `seq` value exists only in the
HTTP query and is absent from the Borsh-serialized leaves and summary. Merkle
validation therefore proves that the returned state belongs to the fixture
batch, but cannot prove that the configured relayer requested or received a
particular sequence. Persisting and reusing the exact settlement sequence is a
configured-relayer trust boundary, not a `NextGoalSide` arithmetic guarantee.

The capture also disproves the previous assumption that `ScoreStat.period`
equals the stat-key prefix. Total keys `1`/`2` at these H2 records return
`period = 4`, and the final record returns `period = 100`; these values match
the score record status. The current relayer/program model expects `0` for
Total and would reject this otherwise valid real proof. That compatibility bug
must be fixed separately before claiming end-to-end oracle settlement works;
it does not change the exact-sequence or trust-boundary result above.

---

## Crank Executor

Implemented in `src/settlement/crank.ts`.

### Retry Policy

Two independent retry loops protect a `resolve_market_onchain` action:

**Anchor transaction retry** (`executeWithRetry` in `crank.ts`):
```typescript
maxRetries = 3
retryDelayMs = 1000 (×2 per attempt)

attempt 0 → 1000ms
attempt 1 → 2000ms
attempt 2 → 4000ms
```

**Proof-gather retry** (`gatherProofWithRetry` in `crank.ts`) — only on `ProofNotReadyError`:
```typescript
proofMaxAttempts = 4
proofBackoffMs = [0, 1000, 2000, 4000]   // 0/1/2/4s → ≤8s total

attempt 0 → 0ms
attempt 1 → 1000ms
attempt 2 → 2000ms
attempt 3 → 4000ms
```

Triggered when `/scores/stat-validation` returns 404 with body matching
"processed scores record" / "could not be found" — race between SSE event
arrival and TxODDS merklization. Non-404 errors (auth, network, 5xx) fail fast
to surface real bugs.

Tunable via `CrankOptions`:
```typescript
new Crank(anchorClient, proofGatherer, {
  proofMaxAttempts: 6,
  proofBackoffMs: [0, 1000, 2000, 4000, 8000, 16000],
});
```

### Action Execution

Sequential (one by one) to avoid nonce conflicts:

```
for each action:
  await executeAction(action)
```

### CrankStatus Events

```typescript
interface CrankStatus {
  fixtureId: number;
  marketSeq: number;
  action: string;     // legacy trigger alias for market lifecycle actions
  status: "pending" | "sent" | "confirmed" | "failed";
  txSig?: string;
  error?: string;
  timestamp: number;
}
```

Emitted via `EventEmitter`, consumed by:
- `ws-server.ts` → push to frontend
- `app/relayer-runtime.ts` → logging + WS broadcast

---

## Solana Transaction Building

### CU Budget

All market-resolution transactions use `ComputeBudgetProgram.setComputeUnitLimit(1_400_000)`.

### Finality

```
resolve_market_with_proof / resolve_market_offchain → Resolved
```

Resolution makes the direct, terminal `Locked -> Resolved` transition in the
same transaction. Proof-backed markets become `Resolved` only after a
successful TxOracle CPI. `PenaltyShot` and `VARCheck` do not use that proof
path: they trust the configured relayer to select the winner submitted through
`resolve_market_offchain`.

There is no pending confirmation state or challenge delay. Immediate finality
is an accepted product limitation, not a temporary implementation detail, so
recovery never creates a follow-up confirmation action. Scoped emergency pause
and separate matcher, resolver, and guardian roles are planned for Phase 6 and
are not implemented today. Once implemented, they will control trusted
resolution before execution rather than reintroduce post-resolution
confirmation.

### Error Recovery

| Error | Handling |
|-------|----------|
| Transaction failure | Retry up to 3x with backoff |
| Anchor error log | Parse for anchor error code, surface in status |
| Proof record not merklized yet | Retry only `ProofNotReadyError` with bounded backoff |
| Other proof/auth/network error | Fail fast and preserve the durable lifecycle action for diagnosis/recovery |
| Ambiguous fill before cleanup | Compare `Market.fill_sequence`; confirm a landed fill or release only after the market is confirmed non-tradable |
| Ambiguous order cleanup | Keep `CLEANUP_PENDING`; confirm Order PDA absence before marking the local order `CANCELLED` |
| Ambiguous Filled-order cleanup | Keep the durable `FILLED` cleanup intent pending; confirm Order PDA absence without changing the local `FILLED` status |

## Current limitations

- The relayer does not yet reject every order using on-chain `UserAccount` balance and `Position` state before local matching.
- Error-text classification is not a substitute for Solana signature reconciliation.
- A timeout action must carry a proof-ready upstream sequence; a missing sequence must be treated as a blocked action, not settled with an arbitrary proof.
- Resolution sequence and proof identity are not yet durably stored with every
  lifecycle intent; restart-safe cursor persistence remains a Phase 3 gap.
