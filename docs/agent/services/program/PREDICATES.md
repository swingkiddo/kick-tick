---
id: program-resolution-predicates
type: specification
title: "Market Resolution Predicates"
service: program
depends_on:
  - program-constants
  - relayer-streams
related_to:
  - program-instructions
  - relayer-triggers
  - relayer-settlement
tags: [oracle, predicates, sequence, baseline, resolution]
---

# Market Resolution Predicates

This document is the canonical resolution contract shared by the Anchor
program and relayer. Code, tests, and service-specific documentation must link
here instead of defining a different stat-key, period, sequence, or outcome
mapping.

## Canonical stat and participant model

TxLINE participant `1` and participant `2` are the identities committed in the
score feed. KickTick does not infer participant identity from event order or
rewrite it from a UI home/away label. The UI may display participant 1 as home
and participant 2 as away only when the fixture metadata provides that mapping.

Ordinary In-play Micro Prediction Markets use cumulative `Total` leaves. Their
base keys are goals `1`/`2`, yellow cards `3`/`4`, red cards `5`/`6`, and
corners `7`/`8`. A market opened during H1, H2, or extra time keeps those same
keys and the `Total` period model. Its opening baseline, rather than a
phase-specific key, separates new events from earlier match statistics.

`PenaltyShootoutShot` is the exception: it uses penalty-shootout (`PE`) keys
`6001`/`6002`. Period-specific keys are permitted for a future market only if
the market question explicitly names that period.

The complete `ScoreStat { key, value, period }` leaf returned by TxLINE is
proof data. The relayer must pass it without changing `key`, `value`, or
`period`. The relayer and program validate that the returned key and period
belong to the model below; neither constructs a replacement leaf. `Total` is
the TxLINE Total period representation (currently prefix/period `0`), and `PE`
is the penalty-shootout representation (currently prefix/period `6000`).

For oracle-backed markets, `A` means participant 1 and `B` means participant
2. `BA` and `BB` are the two cumulative values captured at market opening;
`VA(N)` and `VB(N)` are the unmodified values proved at TxLINE sequence `N`.
`DA(N) = VA(N) - BA` and `DB(N) = VB(N) - BB`.

## Predicate matrix

| MarketType | Opening baseline | Determining event or boundary | Canonical leaves and period | Participant semantics | Predicate and zero-based outcome mapping | Timeout outcome | Required TxLINE sequence | Replay and score-adjustment policy |
|---|---|---|---|---|---|---|---|---|
| `NextGoalSide` | Participant totals `BA`/`BB` at the opening cursor | First `goal` after opening | `1`, `2`; cumulative `Total` | Event participant must be `1` or `2` and must match the changed leaf | At the goal sequence, `(DA > 0, DB = 0, participant = 1)` -> `0`; `(DA = 0, DB > 0, participant = 2)` -> `1`; no change at the deadline -> `2` (`NoGoal`) | `2`, but only from a boundary proof where both deltas are zero | Exact sequence carried by the first determining goal; otherwise the persisted deadline-boundary sequence | Same sequence and proof identity is idempotent. A replay with another sequence is rejected. Missing proof blocks. Both deltas changing, event/leaf disagreement, a negative delta, or an adjustment already reflected at the selected sequence is contradictory and blocks, then voids if it cannot be reconciled. A later adjustment does not replace the selected sequence or resolve twice. |
| `GoalInWindow` | Participant totals `BA`/`BB` at window open | First goal within the window, or the deadline boundary | `1`, `2`; cumulative `Total` | Either TxLINE participant can satisfy the binary market | `DA + DB > 0` -> `0` (`Yes`); both deltas zero -> `1` (`No`) | `1` from the fixed boundary proof when both deltas are zero | Exact first-goal sequence for early `Yes`; otherwise the persisted deadline-boundary sequence | Duplicate resolution is idempotent. Adjustments through the boundary are part of the proved cumulative state. Missing proof blocks; negative deltas or contradictory leaves block and eventually void. An adjustment after the boundary is ignored for this market. |
| `NextCorner` | Participant corner totals `BA`/`BB` at the opening cursor | First `corner` after opening | `7`, `8`; cumulative `Total` | Event participant must match the participant whose total increased | Same mapping as `NextGoalSide`: participant 1 -> `0`, participant 2 -> `1`, no corner -> `2` | `2` from an unchanged boundary proof | Exact first-corner sequence; otherwise the persisted deadline-boundary sequence | Same policy as `NextGoalSide`; a simultaneous/ambiguous delta or event/leaf mismatch blocks and eventually voids rather than selecting a side by evaluation order. |
| `CornerInWindow` | Participant corner totals `BA`/`BB` at window open | First corner within the window, or the deadline boundary | `7`, `8`; cumulative `Total` | Either participant can satisfy the binary market | `DA + DB > 0` -> `0`; both zero -> `1` | `1` from the fixed unchanged boundary proof | Exact first-corner sequence for early `Yes`; otherwise the persisted deadline-boundary sequence | Replay of the selected sequence is idempotent. Adjustments through the boundary are included; later ones are ignored. Missing proof blocks, while negative or contradictory deltas block and eventually void. |
| `NextYellowCard` | Participant yellow-card totals `BA`/`BB` at the opening cursor | First `yellow_card` after opening | `3`, `4`; cumulative `Total` | Event participant must match the participant whose total increased | Same mapping as `NextGoalSide`: participant 1 -> `0`, participant 2 -> `1`, no yellow card -> `2` | `2` from an unchanged boundary proof | Exact first-yellow-card sequence; otherwise the persisted deadline-boundary sequence | Same policy as `NextGoalSide`; amended or rescinded card data already present at the selected sequence must agree with the event and delta or resolution blocks. |
| `YellowCardInWindow` | Participant yellow-card totals `BA`/`BB` at window open | First yellow card within the window, or the deadline boundary | `3`, `4`; cumulative `Total` | Either participant can satisfy the binary market | `DA + DB > 0` -> `0`; both zero -> `1` | `1` from the fixed unchanged boundary proof | Exact first-yellow-card sequence for early `Yes`; otherwise the persisted deadline-boundary sequence | Replay of the selected sequence is idempotent. Adjustments through the boundary are included; later ones are ignored. Missing proof blocks, while negative or contradictory deltas block and eventually void. |
| `RedCardInMatch` | Participant red-card totals `BA`/`BB` when the market opens | First `red_card` after opening, or the configured match/deadline boundary | `5`, `6`; cumulative `Total` | Either participant can satisfy the binary market | `DA + DB > 0` -> `0` (`Yes`); both zero -> `1` (`No`) | `1` only at the fixed match/deadline boundary | Exact first-red-card sequence for `Yes`; otherwise the persisted terminal boundary sequence | Replay of the selected sequence is idempotent. Adjustments at or before the terminal boundary are included; later ones are ignored. Missing proof blocks, while negative or contradictory deltas block and eventually void. |
| `PenaltyShootoutShot` | PE goal totals `BA`/`BB` immediately before the shot | Matching `penalty_outcome` (`Scored` or `Missed`) for the shot; `Retake` is not determining | `6001`, `6002`; `PE` | The shot is bound to its TxLINE participant. Only that participant's PE total may increase | Scored by participant 1 with `(DA > 0, DB = 0)` -> `0`; scored by participant 2 with `(DA = 0, DB > 0)` -> `1`; `Missed` with both zero -> `2` (`NoScore`) | No synthetic miss: missing shot outcome blocks and ultimately voids | Exact matching `penalty_outcome` sequence; a retake keeps the same market open and replaces no cursor | Replayed outcome is idempotent. Participant/delta disagreement, both deltas changing, or a missing exact proof blocks and eventually voids. Later PE updates cannot substitute for the shot sequence. |
| `PenaltyShot` | Identity and participant of the `penalty` event that opened the market; no oracle stat baseline | Matching non-retake `penalty_outcome` | None; trusted off-chain event resolution | Outcome must belong to the same penalty and participant | `Scored` -> `0` (`Yes`); `Missed` -> `1` (`No`); `Retake` leaves the market open | No synthetic miss: missing or contradictory terminal data -> void | Persist the exact outcome event sequence for audit and idempotency; no TxOracle stat proof | Same event identity/sequence is idempotent. A mismatched participant, missing correlation, conflicting replay, or score adjustment cannot choose an outcome and therefore blocks, then voids if unrecoverable. |
| `VARCheck` | Identity and participant of the `var` event that opened the market; no oracle stat baseline | Matching `var_end` | None; trusted off-chain event resolution | `var_end` must correlate to the open VAR check; participant is not inferred when absent upstream | `Overturned` -> `0` (`Yes`); `Stands` -> `1` (`No`) | No synthetic `Stands`: missing or contradictory terminal data -> void | Persist the exact `var_end` sequence for audit and idempotency; no TxOracle stat proof | Same event identity/sequence is idempotent. Missing correlation, conflicting replay, or an unrelated score adjustment blocks and eventually voids. |

## Boundary and failure rules

An event-driven market is bound to the event's own TxLINE sequence. A
cumulative window may resolve early only from the first determining event
inside its interval. Its negative timeout uses a durable boundary cursor: the
latest proof-capable score record at or after the opening cursor whose upstream
timestamp is not later than the deadline, selected and persisted when the
relayer observes the boundary.
It must not use an arbitrary latest proof obtained later. A match-terminal
boundary follows the same rule using the terminal score record.

The relayer persists the selected sequence with the resolution intent before
requesting a proof or submitting a transaction. Restart and retry reuse that
sequence and proof identity. A proof-not-ready response is retryable and does
not advance the cursor. If no suitable boundary cursor has been observed, the
market remains blocked. Once the configured recovery policy determines that
the exact proof or correlated off-chain event cannot be recovered, the market
is voided; it is never resolved from a convenient later record.

The API's exact-sequence behavior and whether TxOracle cryptographically binds
that sequence are separate verification requirements. Until that verification
is complete, the configured relayer is trusted to request and persist the
right sequence; this trust boundary does not relax the selection rules above.

## Current implementation gaps

This specification is normative; the current implementation is not yet fully
compliant. The remaining Phase 3 work must address these known differences:

- program and relayer constants still use obsolete phase prefixes and PE keys
  `5001`/`5002` instead of canonical `6001`/`6002`;
- market creation currently derives `period` from the live match phase instead
  of retaining cumulative `Total` for ordinary markets;
- the proof gatherer reconstructs parts of `ScoreStat` instead of forwarding
  the API leaf unchanged;
- binary cumulative predicates currently prove only the participant 1 leaf,
  rather than `DA + DB`;
- timeout selection uses the latest observed cursor and resolution cursors are
  not yet durably attached to lifecycle intents across restart;
- the baseline cursor is not yet persisted with the captured baseline, and the
  relayer currently describes `PenaltyShootoutShot` as binary while the program
  exposes its participant 1 / participant 2 / no-score outcomes;
- off-chain timeouts currently synthesize `No` rather than voiding when the
  determining event is missing;
- exact-sequence API semantics and on-chain sequence authentication remain to
  be verified, and V3 multiproof settlement is not yet the active path.

These are implementation gaps, not alternative market semantics. Do not copy
their current behavior into new documentation or clients.
