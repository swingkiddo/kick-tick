---
id: program-migration
type: specification
title: "Account Layout and Deployment Migration Strategy"
service: program
depends_on:
  - program-architecture
  - program-invariants
related_to:
  - program-build
  - program-deploy
  - integration-environment
tags: [migration, accounts, idl, deployment, compatibility]
status: accepted
---

# KickTick — Account Layout and Deployment Migration Strategy

## Decision

KickTick will use a fresh deployment with a new program ID for the hardening
account-layout changes. Existing devnet state does not need to be preserved:
all current markets, positions, orders, user ledgers, and vaults contain only
development/test state and may be recreated.

Until the production release boundary, every incompatible serialized-layout or
PDA-semantics change uses another fresh program ID. KickTick will not add
temporary `realloc` instructions, dual-layout deserializers, or state-copy
instructions for disposable devnet data.

This decision applies to the Phase 0 layout described below. It does not
authorize a deployment by itself; builds and deployments still use the
repository scripts and the required validation workflow.

## Rationale

A same-program migration would require all of the following:

- migration instructions for Config and every existing Position and Market;
- rent-funded reallocation for enlarged accounts;
- dual-layout detection before the new fields can be read safely;
- ordering and retry rules for partially migrated PDA graphs;
- old and new IDLs and manual byte decoders running at the same time;
- recovery when a market, position, and its orders are not migrated atomically.

None of that complexity preserves valuable state in the current devnet/MVP.
A fresh program ID also gives every PDA a new address because the program ID is
part of PDA derivation, making accidental cross-layout account use fail closed.

## Layout version policy

`Config.schema_version: u8` is the single deployment-wide layout marker. The
initial hardened layout uses version `1`.

Position and Market do not repeat the version byte. They are accepted only when:

1. their owner is the configured KickTick program ID;
2. their Anchor discriminator matches the requested account type;
3. the loaded Config has the supported `schema_version`;
4. the account length matches the layout expected by that program/IDL version.

The program ID and IDL checksum identify the deployed binary/interface; the
Config version identifies its serialized account generation. Relayer and
frontend startup must fail with an explicit incompatible-layout error rather
than interpreting unknown bytes.

Future incompatible layouts increment `schema_version` and, before production,
receive another program ID. After production state exists, a separate migration
design is required and this disposable-state policy no longer applies.

## Target account fields and lengths

All lengths include the 8-byte Anchor account discriminator. Borsh unit enums
occupy one byte. `Option<u8>` reserves two bytes at maximum serialization size.
No Rust alignment padding is included in Borsh account serialization.

### Config — 243 bytes

```text
Config
├── schema_version: u8                 1
├── admin: Pubkey                     32
├── relayer: Pubkey                   32
├── txoracle_program_id: Pubkey       32
├── daily_scores_merkle_roots: Pubkey 32
├── treasury: Pubkey                  32
├── min_liquidity: u64                 8
├── collateral_mint: Pubkey           32
├── collateral_decimals: u8            1
├── collateral_token_program: Pubkey  32
└── bump: u8                           1
```

```text
LEN = 8 + 1 + (7 * 32) + 8 + 1 + 1 = 243
```

Changes from the current 218-byte layout:

- add `schema_version: u8`;
- remove the unused `finality_delay: i64`;
- add `treasury: Pubkey` for terminal dust and future configured receipts;
- preserve all collateral and oracle configuration fields.

The field order above is canonical. Manual decoders must not retain the old
offsets for `admin`, `relayer`, or `min_liquidity`.

### Position — 126 bytes

```text
Position
├── owner: Pubkey                  32
├── market: Pubkey                 32
├── shares: [u64; 3]               24
├── locked_shares: [u64; 3]        24
├── active_orders: u32              4
├── claimed: bool                   1
└── bump: u8                        1
```

```text
LEN = 8 + 32 + 32 + 24 + 24 + 4 + 1 + 1 = 126
```

The current hardened layout is 126 bytes. `active_orders` is inserted before
`claimed` and is initialized to zero for every new Position. The previous
122-byte layout is rejected by strict clients and requires fresh Position PDA
state.

### Market — 98 bytes

The Phase 0 Market fields and allocated length remain 98 bytes. The serialized
meaning is nevertheless incompatible because the obsolete pending-resolution
status has been removed:

```text
Open = 0
Locked = 1
Resolved = 2
Voided = 3
```

The old deployment encoded `Resolved = 3` and `Voided = 4`. No old Market byte
array may be decoded using the new enum definition.

`settlement_sequence` is not added in this layout. It may be introduced only if
TxOracle proof data can authenticate that sequence on-chain. An unauthenticated
field selected by the relayer would not strengthen the trust model. Because
devnet state is disposable, a later authenticated-sequence layout can use a
fresh deployment rather than speculative semantic fields or padding now.

### Unchanged account allocations

| Account | Length | Migration note |
|---|---:|---|
| `UserAccount` | 58 | Layout unchanged; recreated under the new program ID. |
| `OrderAccount` | 118 | Layout unchanged; recreated and still decoded strictly. |
| `Match_` | Current `Match_::LEN` | Layout unchanged; fixture test state is recreated. |
| SPL UserVault/MarketVault | Token account size | New authorities/addresses derive from new program PDAs. |

## IDL and decoder update inventory

### Generated-IDL consumers

These consumers deserialize through the generated Anchor IDL and must be built
from the new contracts artifact:

- `relayer/src/infrastructure/solana/context.ts`;
- `relayer/src/infrastructure/solana/account-reader.ts`;
- the relayer market, order, fill, CTF, resolution, and cleanup gateways;
- `kicktick/scripts/read-config.ts` and `kicktick/scripts/read-account.ts`;
- Anchor TypeScript tests under `kicktick/tests/`;
- the signing client in `frontend/src/lib/kicktickClient.ts`.

The authoritative generated file is `kicktick/target/idl/kicktick.json`.
`scripts/build.sh` copies that exact artifact to:

- `relayer/src/idl/kicktick.json`;
- `frontend/public/idl/kicktick.json`.

### Manual byte decoders and enum consumers

These locations must be updated explicitly; copying the IDL is insufficient:

| Consumer | Required update |
|---|---|
| `frontend/src/lib/kicktickClient.ts` | Config offsets and length; Position `active_orders`, `claimed`, and bump offsets; Market status tags. |
| `frontend/src/admin/AdminConfig.tsx` | Config offsets; remove `finalityDelay`; display schema version and treasury. |
| `frontend/src/admin/AdminAuthGuard.tsx` | Move the manually read admin offset after `schema_version`, or replace manual decoding with the IDL coder. |
| `frontend/src/admin/AdminTrading.tsx` | Remove `RESOLVED_PENDING` from the status-name table and consume `active_orders` where position cleanup is shown. |
| `frontend/src/lib/clobTypes.ts` | Remove the pending-resolution status from the public client type. |
| `relayer/src/infrastructure/solana/account-reader.ts` | Remove `resolvedPending` mapping and reject unknown Config schema versions. |
| `relayer/src/domain/markets.ts` and lifecycle/action modules | Remove `RESOLVED_PENDING`/CONFIRM transitions and recovery work. |
| `relayer/src/clob/ws-api.ts` | Require the 110-byte market-scoped Order layout and reject stale account lengths explicitly. |

Any additional direct `getAccountInfo` decoder found by repository search must
be added to this table before the layout implementation is merged.

## Program ID and configuration inventory

The new program ID must be propagated from the generated deployment keypair,
never copied by hand into only one subsystem. At minimum, update and verify:

- `declare_id!` in `kicktick/programs/kicktick/src/lib.rs`;
- KickTick entries in `kicktick/Anchor.toml`;
- the generated IDL `address`;
- `relayer/config/constants.json` and `KICKTICK_PROGRAM_ID`;
- `VITE_KICKTICK_PROGRAM_ID` and frontend runtime configuration;
- `scripts/run.sh` development defaults;
- the network deployment artifact and `docs/agent/integration/ENVIRONMENT.md`.

PDA seeds remain unchanged, but every resulting PDA changes because it is
derived against the new program ID.

## Deployment and IDL isolation procedure

All build/deploy operations use `/scripts` as required by the repository rules.

1. Generate a new KickTick program keypair for the hardened deployment. Never
   overwrite or commit either old or new private key material.
2. Update the source declaration and Anchor network mapping to the derived new
   public program ID.
3. Run `./scripts/build.sh contracts` and complete Rust/Solana validation before
   any deployment.
4. Assert the generated IDL address equals the new program ID.
5. Record a checksum of `kicktick/target/idl/kicktick.json`.
6. Build relayer and frontend only after the contracts IDL exists. Missing IDL
   must be a hard failure; a stale copied IDL must never be retained silently.
7. Assert both copied IDL files have the same checksum as the contracts IDL.
8. Run `./scripts/deploy.sh devnet` and record program ID, deployment slot,
   Config schema version, network addresses, and IDL checksum in the deployment
   artifact.
9. Point relayer and frontend to the new program only when their configured
   program ID, loaded IDL address, and on-chain Config schema version all match.
10. Recreate test Config, users, fixtures, markets, orders, and vaults; do not
    copy serialized old accounts.
11. Complete the devnet smoke and recovery tests before retiring the old route.

The relayer must refuse startup on any mismatch. The frontend must show an
explicit incompatible deployment error instead of falling back to a bundled or
previously cached IDL.

## Retirement of the current devnet deployment

The current devnet program ID is
`LLQr8aHZrYMCGyncFVK1hnxXbPCFKxSrANuEBguCgND`. It becomes a retired test
deployment after cutover.

- stop the old relayer and frontend routes;
- archive its deployment artifact and IDL checksum as `retired` metadata;
- remove the old ID from active environment defaults and test runners;
- withdraw or abandon only explicitly disposable test collateral;
- do not submit new markets, orders, fills, or resolutions to it.

Do not close the old program immediately. Keeping its program data available
during the smoke window provides a clean configuration rollback. Program close
is a separate destructive operation requiring explicit approval after the new
deployment is accepted.

## Rollback procedure

Rollback changes service routing, not account layouts:

1. stop relayer intake and settlement for the new deployment;
2. preserve its SQLite database, deployment artifact, logs, IDL, and checksum;
3. select one complete archived deployment bundle: program ID, matching IDL,
   environment values, and database;
4. restart relayer and frontend only after all bundle consistency checks pass;
5. never load new-layout accounts with an old IDL or merge databases from two
   program IDs.

Because state is disposable, the preferred rollback after a failed smoke test
is to fix the issue and create another fresh deployment. Routing back to the
old deployment is only a short diagnostic fallback, not a state migration.

## Acceptance checks

- [ ] Fresh deployment decision is recorded and approved.
- [ ] Config, Position, and Market target lengths are asserted in Rust tests.
- [ ] Config schema version is checked by relayer and frontend.
- [ ] Every generated-IDL and manual decoder consumer in this document is updated.
- [ ] Old program ID, stale IDL, wrong checksum, and wrong schema version each fail closed.
- [ ] Deployment artifact records the effective IDL checksum and network configuration.
- [ ] Old and new SQLite/IDL/deployment bundles cannot be mixed.
- [ ] Retirement leaves no active service routing to the old program.
