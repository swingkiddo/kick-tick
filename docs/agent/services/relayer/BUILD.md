---
id: relayer-build
type: howto
title: "Build, Run & Scripts"
service: relayer
depends_on:
  - relayer-readme
related_to:
  - relayer-streams
  - integration-environment
tags: [build, run, scripts, docker, dev]
---

# Build, Run & Scripts

All service builds and runtime launches use the repository scripts. Host-side
execution is not the supported operational path.

## Build and run

```bash
./scripts/build.sh relayer
./scripts/run.sh relayer
```

Run detached when the frontend will be started separately:

```bash
./scripts/run.sh relayer -d
```

The default container is `kicktick-relayer` and listens on port `8080`. SQLite
is persisted under `relayer/data/` unless `CLOB_DB_PATH` is overridden.

Run relayer-only tests through the Docker test runner:

```bash
./scripts/test.sh relayer
```

Run the Docker E2E acceptance suite with:

```bash
./scripts/test.sh e2e
```

`./scripts/test.sh all` runs contracts, relayer, then E2E coverage. The
host-side `npm run dev`, `npm run build`, `npm run start`, and direct test
commands are debugging internals, not the supported project workflow.

## Docker test session

`./scripts/test.sh e2e` first builds `kicktick-tests:dev`, then runs the full
test session inside that container. The contracts toolchain supplies the local
validator and program deployment; the same container runs a local TxLINE mock,
the production relayer entrypoint, and Mocha. No devnet API, live TxLINE
credentials, or frontend test mode participates in this path.

Within an E2E session, startup is ordered as follows:

1. Start the owned validator with a disposable ledger; deploy KickTick and
   initialize Config and the test collateral mint.
2. Start the authenticated local REST/SSE TxLINE mock from a scenario in
   `tests/fixtures/txline/`.
3. Start the unchanged relayer entrypoint with local RPC and TxLINE URLs,
   temporary SQLite, deterministic admin credentials, and `TEST_MODE=false`.
4. Wait for the relayer WebSocket endpoint, execute the suite, then stop the
   relayer, mock, and validator and remove temporary resources.

The relayer manager can restart the relayer with the same SQLite database for
recovery coverage. That restart deliberately does not restart the validator or
the TxLINE mock.

### TxLINE mock boundary

The mock substitutes the external REST/SSE transport only. It validates the
test authentication headers, serves fixture and score snapshots/updates,
streams published score events, emits heartbeats, accepts reconnects, and has
prepared proof endpoints. The live relayer logic remains in use: ingestion,
market lifecycle, WebSocket protocol, SQLite persistence and recovery, Anchor
client, and signed Solana transactions are not mocked.

This harness does not execute TxOracle CPI proof resolution; that requires a
local TxOracle BPF fixture. Existing relayer proof tests continue to cover the
proof-gathering boundary separately.

## Environment

The relayer loads the repository `.env` first and `relayer/.env` as an override.

```text
TXLINE_JWT=
TXLINE_API_TOKEN=
TXLINE_API_HOST=https://txline-dev.txodds.com
SOLANA_RPC_URL=https://api.devnet.solana.com
SOLANA_RPC_MIN_INTERVAL_MS=750
SOLANA_KEYPAIR_PATH=~/.config/solana/id.json
KICKTICK_PROGRAM_ID=LLQr8aHZrYMCGyncFVK1hnxXbPCFKxSrANuEBguCgND
TXORACLE_PROGRAM_ID=6pW64gN1s2uqjHkn1unFeEjAwJkPGHoppGvS715wyP2J
COLLATERAL_MINT=4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU
WS_PORT=8080
CLOB_DB_PATH=/app/data/kicktick-clob.sqlite
TEST_MODE=false
TEST_AUTH_REQUIRED=false
```

The private key may also be supplied as `SOLANA_PRIVATE_KEY` in hex. Never
commit either key form.

`TEST_MODE=true` enables the development control plane. `NODE_ENV=development`
enables it as well. E2E explicitly sets `TEST_MODE=false` and uses the local
TxLINE mock instead of this control plane. The current runtime always performs
full TxLINE authentication, ingestion, recovery, and scheduled jobs; `CLOB_ONLY_MODE` is
not currently active. `TEST_AUTH_REQUIRED=false` bypasses the test-admin
signature gate and is safe only for trusted local development.

`SOLANA_RPC_MIN_INTERVAL_MS` throttles all relayer HTTP RPC requests through a
shared fetch adapter. Increase it when the public devnet endpoint responds with
rate-limit errors.

## IDL flow

The contracts build produces:

```text
kicktick/target/idl/kicktick.json
```

`./scripts/build.sh relayer` copies it to:

```text
relayer/src/idl/kicktick.json
```

`src/clients/anchor-client.ts` loads the copied file at runtime and overrides
its address with the configured KickTick program ID.

## Diagnostic scripts

Run these inside the relayer container when needed:

```bash
docker exec -it kicktick-relayer npx ts-node src/scripts/cpi-spike.ts
docker exec -it kicktick-relayer npx ts-node src/scripts/verify-tokens.ts
```

The CPI spike checks TxOracle proof feasibility. Token verification checks the
devnet TxL and USDC collateral mint accounts. Neither script is part of normal startup.

## Wallet order runner

The repository runner mounts the root `wallets/` directory read-only and sets
`TEST_WALLETS_DIR` inside the container:

```bash
TEST_MARKET=<market-pda> \
TEST_WALLETS=wallet-01.json,wallet-02.json \
./scripts/run.sh test-runner
```

The variables must be supplied through the relayer environment file or a
container-compatible environment configuration. `TEST_MARKET` is required;
`TEST_WALLETS`, `TEST_WS_URL`, `TEST_QUANTITY`, and `TEST_PRICE_BPS` are
optional.

## Debugging

- `docker logs -f kicktick-relayer` shows startup, recovery, and SSE logs.
- Timestamped raw SSE logs are written under `relayer/logs/`.
- `relayer/data/` contains durable CLOB and lifecycle state; do not delete it
  while investigating recovery.
- If the IDL is stale, build contracts first and rebuild the relayer image.
- Missing TxLINE credentials trigger guest-auth fallback with limited access.
