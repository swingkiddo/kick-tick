# KickTick

KickTick is an **In-play Micro Prediction Market** application on Solana. It
lets users trade USDC-backed positions on short football events, such as the
next goal, corner, or card. Markets remain open while their outcome is
uncertain, lock when it becomes determinable or reaches its deadline, and then
resolve from verifiable TxLINE data.

Built for the **World Cup Hackathon — Superteam × Solana**, powered by TxODDS.

> KickTick is a devnet MVP. It has not undergone a production security audit.

## How it works

```text
TxLINE live data and proof API
              |
              v
Relayer: SSE ingestion, durable CLOB, lifecycle, settlement crank
              |                                  |
              v                                  v
KickTick Anchor program <------------------ Vite/React frontend
USDC custody, positions, claims              wallet, markets, orderbooks
              |
              v
TxOracle CPI validates oracle-backed resolutions
```

1. The relayer consumes live fixture updates from TxLINE.
2. A trigger opens a short-lived market for a defined event window.
3. Users sign binary YES/NO limit orders; the relayer verifies, persists, and
   matches them with price-time priority.
4. Matched fills settle against on-chain USDC collateral and positions.
5. The relayer locks the market once the outcome is known, or after its
   deadline, then resolves it through TxOracle CPI or the permitted relayer
   resolution path.
6. Holders claim winning or voided shares to their UserVault and can withdraw
   their USDC.

## Components

| Component | Location | Responsibility |
|---|---|---|
| Anchor program | `kicktick/` | Market lifecycle, SPL USDC custody, positions, settlement, and claims |
| Relayer | `relayer/` | TxLINE SSE ingestion, SQLite-backed CLOB, WebSocket API, proof gathering, and transaction submission |
| Frontend | `frontend/` | Vite/React wallet client for live markets, trading, portfolio, and claims |

## Quick start

KickTick services run through the repository scripts and Docker. Configure a
devnet Solana wallet and the relayer environment first; do not commit private
keys or credentials.

```bash
# Build the images (development profile)
./scripts/build.sh all dev

# Start the integrated stack
./scripts/run.sh all

# Or start it in the background
./scripts/run.sh all -d
```

The frontend is served on `http://localhost:3000`; the relayer WebSocket
service listens on port `8080`.

For a devnet deployment, use the deployment wrapper. It builds the contracts
image when needed and records deployment data in `deployment-devnet.json`.

```bash
./scripts/deploy.sh devnet
```

## Build and test

Use the supplied scripts for all builds, service runs, deployments, and tests.

```bash
# Build one component
./scripts/build.sh contracts
./scripts/build.sh relayer
./scripts/build.sh frontend

# Run Docker-based test suites
./scripts/test.sh contracts
./scripts/test.sh relayer
./scripts/test.sh e2e
```

See [`scripts/test.sh`](scripts/test.sh) for the available test suites and
[`scripts/run.sh`](scripts/run.sh) for service modes.

## Configuration

The default target is Solana devnet. The canonical list of program IDs,
endpoints, token mints, and environment variables is maintained in
[`docs/agent/integration/ENVIRONMENT.md`](docs/agent/integration/ENVIRONMENT.md).

Key relayer settings include:

| Variable | Purpose |
|---|---|
| `TXLINE_JWT` / `TXLINE_API_TOKEN` | TxLINE authentication credentials |
| `SOLANA_KEYPAIR_PATH` | Relayer transaction-signing keypair path |
| `SOLANA_RPC_URL` | Solana RPC endpoint |
| `KICKTICK_PROGRAM_ID` | KickTick program address |
| `TXORACLE_PROGRAM_ID` | TxOracle program address |
| `CLOB_DB_PATH` | Persistent SQLite database path |
| `VITE_RELAYER_WS_URL` | Frontend WebSocket URL |

Create local environment files as needed and keep them outside version control.
The development test control plane is enabled by `TEST_MODE=true` or
`NODE_ENV=development`; do not expose it outside a trusted environment.

## Documentation

Start with the [agent documentation index](docs/agent/AGENTS.md).

| Topic | Documentation |
|---|---|
| Product and system overview | [`docs/agent/overview/`](docs/agent/overview/) |
| Anchor program | [`docs/agent/services/program/`](docs/agent/services/program/) |
| Relayer, CLOB, and WebSocket API | [`docs/agent/services/relayer/`](docs/agent/services/relayer/) |
| Frontend | [`docs/agent/services/frontend/`](docs/agent/services/frontend/) |
| Cross-service data flow and configuration | [`docs/agent/integration/`](docs/agent/integration/) |
| Operations and troubleshooting | [`docs/agent/operations/`](docs/agent/operations/) |

## Development status

The devnet MVP includes the on-chain market lifecycle, USDC custody,
SQLite-backed CLOB matching, relayer recovery, TxLINE ingestion, proof-based
resolution, and a wallet-facing trading interface. Production hardening,
including additional reconciliation and audit work, remains outstanding.
