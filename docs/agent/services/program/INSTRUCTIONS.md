---
id: program-instructions
type: reference
title: "On-Chain Instructions"
service: program
depends_on:
  - program-architecture
  - program-constants
related_to:
  - program-build
  - integration-data-flow
  - program-resolution-predicates
tags: [instructions, CPI, settlement, clob, market]
---

# KickTick — On-Chain Instructions

The public instruction names below are the Anchor/IDL API. The relayer is authorized through `Config` for
CLOB settlement and off-chain resolution. Users sign their own collateral and
claim operations.

## Configuration and fixture setup

### `init_config`

Creates the one-per-program Config PDA. The signer becomes `admin` and is also
the initial `relayer`. It stores the configured oracle program ID. The retained
`daily_scores_merkle_roots` field is a legacy layout field; settlement derives
the timestamp-bound daily roots address from the effective oracle program ID.

### `init_match`

Creates a `Match_` account from a positive fixture ID and home/away team names.
The signer must be the Config admin. It also verifies and creates the system-
owned match vault PDA.

Arguments:

```text
fixture_id: i64
home_team: String   // max 64 bytes
away_team: String   // max 64 bytes
```

### `set_relayer`

Admin-only rotation of the relayer authority stored in Config. The new key
cannot be the default public key.

## User collateral

### `init_user`

Creates the user collateral bookkeeping account and its SPL token vault.

### `deposit`

Transfers configured USDC from the user's token account to the user vault and increments
`UserAccount.available_balance`. The amount must be positive.

### `withdraw`

Transfers available USDC from the user vault back to the user's token account. It
rejects zero amounts and withdrawals larger than the available balance.

### `split`

Binary-only complete-set creation while the market is Open. It moves an exact
USDC base-unit amount from the user's available collateral into MarketVault and
credits the same amount of YES shares and NO shares to the user's Position.

### `merge`

Binary-only inverse of `split` while the market is Open. It burns equal,
unlocked YES and NO shares and returns the same number of USDC base units from
MarketVault to the user's available collateral.

## Order lifecycle

### `create_order`

Creates `OrderAccount` at `['order', owner, nonce]` for a binary Open market.
The owner supplies side, outcome index, price, quantity, and nonce. The order
inherits the market lifetime and is accepted only while the market is `Open`
and before its deadline; price must be 100..=9,900 bps on a 100-bps tick, and
quantity must be at least 100 base units.

A BUY moves `ceil(quantity × price_bps / 10_000)` from available balance into
the exact `reserved_collateral` stored on the order. A SELL locks the requested
outcome shares in the owner's Position. The Position is initialized when
needed, the market's open-position count is incremented only for a new
Position, and `Position.active_orders` is incremented once after the order is
successfully created.

### `cancel_order`

Owner-only cancellation for an Open or Partial order. It returns the exact
remaining BUY reserve to available balance or unlocks the remaining SELL
shares, decrements `Position.active_orders`, marks the order Cancelled, and
closes the Order PDA to the owner. Counter underflow rejects the entire
instruction.

### `cleanup_order`

Permissionless market-terminal cleanup for an Open or Partial order. Any caller
may invoke it once the market is no longer Open or when the clock reaches the
exact `Market.expires_at` boundary, even if the market account is still Open.
It releases the same remaining resources as owner cancellation, decrements
`Position.active_orders` exactly once, and closes the Order PDA exclusively to
the original owner; the caller cannot receive the rent or released assets.

### `close_filled_order`

Permissionless cleanup for a Filled Order PDA. It requires both
`remaining_quantity == 0` and `reserved_collateral == 0`, does not load or
modify a Position, and closes the account exclusively to the recorded order
owner. Open, Partial, and Cancelled orders are rejected.

## Market lifecycle

### `init_market`

Creates an Open Market and its SPL token MarketVault. The signer must be the
Config admin.

Arguments:

```text
fixture_id: i64
market_type: MarketType
market_seq: u64
params: MarketParams
deadline_seconds: i64  // must be positive
```

`MarketParams` captures participant, period, and baseline values used later by
oracle proof settlement. Outcome count is derived from the market type: binary
markets have two outcomes and side markets have three.

### `lock_market`

Moves an `Open` market to `Locked`, which rejects further fills. The intended
trigger is event-driven: when an SSE event makes the outcome determinable (for
example, a goal for a next-goal market), the relayer locks immediately before
resolution. If no determining event occurs, the market can be locked after
`expires_at`; after expiry the instruction is permissionless. The instruction
does not implement a fixed 15-second pre-deadline lock window.

### `resolve_market_with_proof`

Resolves an oracle-backed market through the rollout-compatible TxOracle V2
CPI. `resolve_market_with_proof_v3` accepts the IDL 1.5.6
`StatValidationInputV3` multiproof and calls `validate_stat_v3`. The caller
supplies the proof accounts and selected proof payload. The instruction
checks the market's captured oracle context and moves the market to
`Resolved` when the predicate succeeds.

The instruction and its callers must implement the canonical per-market rules
in `program/PREDICATES.md`: unmodified API leaves, cumulative Total baselines
for ordinary markets, PE `6001`/`6002` for shootout markets, both participant
leaves where the predicate covers either side, and the exact determining or
deadline-boundary TxLINE sequence.

V3 binary markets evaluate one binary predicate over both participant leaves.
V3 ternary markets reuse the identical authenticated payload for two CPI calls,
changing only the single-leaf strategy; each CPI return value is decoded
independently. TxOracle's four multiproof errors fail closed before `Market` is
mutated, while a decoded `false` remains a valid predicate result.

### `resolve_market_offchain`

Relayer-only resolution for `PenaltyShot` and `VARCheck`. It accepts a zero-
based winner outcome index and moves the market directly to `Resolved`.
The relayer must derive that index from the correlated event and sequence in
`program/PREDICATES.md`; a timeout is not permission to synthesize `No`.

### Immediate resolution finality

Both resolution instructions make the direct, terminal
`Locked -> Resolved` transition. A proof-backed market becomes `Resolved` only
after its TxOracle CPI succeeds; `PenaltyShot` and `VARCheck` instead trust the
configured relayer to select the winner passed to `resolve_market_offchain`.
There is no pending confirmation state or challenge delay. Immediate finality
is an accepted product limitation, not a temporary implementation detail.

Scoped emergency pause and separate matcher, resolver, and guardian roles are
planned for Phase 6. They are not implemented in the current program and must
not be treated as current protection or as a post-resolution challenge path.
Once implemented, those controls will limit or stop trusted resolution before
it executes; they will not restore a pending confirmation state.

### `void_market`

Admin-only transition to `Voided`. The market's `void_payout_bps` values define
the proportional payout for all held shares.

## CLOB settlement

The relayer matches signed orders off-chain and submits the resulting fills on
chain. The program validates prices, quantities, user balances, position
ownership, and monotonically increasing `fill_sequence` values.

### `settle_complete_set`

Creates a binary YES/NO complete set and debits the participants' stored BUY
reserves at the supplied outcome prices. The price vector must sum to the price
scale. Integer remainder is assigned deterministically to an order with enough
remaining reserve, so the MarketVault receives exactly the share quantity.

Only binary markets are accepted. Complementary BUY orders may mint a complete
set automatically; ternary complete-set settlement is unsupported.

The typed context contains `relayer`, `config`, `market`, `market_vault`,
`collateral_mint`, and `token_program`. For each outcome, sorted by outcome
index, the relayer supplies four writable remaining accounts in this order:
`user_account`, `user_vault`, `order`, `position`.

### `settle_share_trade`

Transfers an outcome's shares from seller to buyer and transfers the buyer's
USDC payment to the seller's available balance. The seller must hold enough
unlocked shares and the fill sequence must be the next accepted sequence.
The buyer's stored reserve is consumed directly and any final remainder is
released when the order becomes fully filled. Either settlement path changes a
fully consumed order to Filled and decrements its Position's `active_orders`
exactly once; partial fills leave the counter unchanged.

### `settle_merge`

Settles two active SELL orders for complementary outcomes in a binary Open
market. The relayer supplies the next `fill_seq`, the shared quantity, and
typed `yes` and `no` participant account groups. Each group contains `owner`,
`account`, `vault`, `position`, and `order`; YES and NO are derived from the
validated order outcome indices rather than supplied in account data.

The instruction requires distinct participants, valid user-vault custody,
Position and Order PDAs, SELL orders for outcomes 0 and 1, enough locked
shares, and `yes.price_bps + no.price_bps <= 10_000`. It burns equal quantities
of YES and NO shares, pays the sellers from MarketVault, and decreases both
`Market.collateral` and the vault by the quantity. The NO seller receives the
floor-rounded price cost; the remaining base units go to the YES seller, which
ensures both sellers receive at least their limit price and total payout equals
the released collateral. A full fill marks each order Filled and decrements its
Position's `active_orders` once; every accepted fill increments
`Market.fill_sequence` once.

## Redemption and cleanup

### `claim`

User-only payout operation. For a Resolved market it credits the user's UserVault
with the winning shares. For a Voided market it applies `void_payout_bps` to all
shares. Claim requires `active_orders == 0` and zero `locked_shares` for every
supported outcome. The payout reduces `Market.collateral` and the Position is
marked `claimed` but remains on-chain, including for a losing zero-payout
Position. A repeated claim and a non-terminal market are rejected.

### `cleanup_position`

Relayer-authorized cleanup for a claimed Position in a Resolved or Voided
market. It requires zero active orders and zero locked shares, closes the
Position, decrements `open_positions`, and returns rent to the Position owner.

### `close_market_vault`

Admin-only final cleanup after the market is terminal and positions have been
handled. It transfers the full remaining MarketVault balance to the configured
dust recipient, then closes the vault atomically to the selected rent
recipient.

### `sweep_terminal_dust`

Permissionless terminal cleanup for a terminal market. It is available only
after `open_positions == 0` and transfers the full remaining MarketVault
balance to a collateral token account owned by `Config.dust_recipient`.
`Market.collateral` remains the authoritative claim liability, so unsolicited
transfers never increase claims. It emits `TerminalDustSwept`; a repeated call
is a zero-amount no-op.

## Public instruction summary

| Instruction | Authority | Main effect |
|---|---|---|
| `init_config` | First admin | Creates Config |
| `init_match` | Config admin | Creates Match_ and match vault |
| `set_relayer` | Config admin | Rotates relayer |
| `init_user` | User | Creates collateral accounts |
| `deposit` / `withdraw` | User | Moves available USDC |
| `split` / `merge` | User | Converts USDC to/from a binary complete set |
| `create_order` | User | Reserves BUY collateral or SELL shares |
| `cancel_order` | User | Releases and closes an active order |
| `cleanup_order` | Any caller after lock/deadline | Releases a terminal order and closes it to owner |
| `close_filled_order` | Any caller for a fully consumed order | Closes a Filled Order PDA to its recorded owner |
| `init_market` | Config admin | Creates Open Market and vault |
| `lock_market` | Authority | Freezes market |
| `resolve_market_with_proof` | Resolver | CPI oracle resolution |
| `resolve_market_offchain` | Config relayer | Trusted off-chain resolution |
| `void_market` | Config admin | Voids market |
| `settle_complete_set` | Config relayer | Creates binary complete sets |
| `settle_share_trade` | Config relayer | Transfers shares between users |
| `claim` | User | Pays at most once and preserves the claimed Position |
| `cleanup_position` | Config relayer | Closes a claimed, fully released Position to its owner |
| `close_market_vault` | Config admin | Closes terminal market vault |
| `sweep_terminal_dust` | Permissionless | Sends terminal void dust to configured recipient |
