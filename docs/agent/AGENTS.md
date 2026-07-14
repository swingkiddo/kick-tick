---
id: agents-index
type: overview
title: "Agent Navigation Map"
service: overview
depends_on: []
related_to: []
tags: [index, navigation, entry-point]
---

# KickTick — Agent Navigation Map

> **Hackathon:** World Cup Hackathon — Superteam × Solana, powered by TxODDS
> **Track:** Prediction Markets & Settlement ($18k USDT)
> **Deadline:** July 19, 2026

---

## Project DNA

In-play Micro Prediction Markets on Solana. Create and resolve short sports
event markets in under 60 seconds using live TxODDS/TxLINE data and on-chain
Merkle-proof settlement. The product follows a Polymarket-style position and
outcome model for fast in-play events.

---

## Three Subsystems

| # | Subsystem | Dir | Language | Purpose |
|---|-----------|-----|----------|---------|
| 1 | **Anchor Program** | `kicktick/programs/kicktick/` | Rust (Anchor 1.0.0) | On-chain PDAs, positions, outcomes, CPI resolution |
| 2 | **Relayer** | `relayer/` | Node/TS | Off-chain crank: SSE ingestion, market triggers, proof gathering, tx builder |
| 3 | **Frontend** | `frontend/` | Vite + React + Tailwind | Wallet-facing live CLOB terminal |

---

## Documentation Structure

```
docs/agent/
├── AGENTS.md                      ← this file (root index)
├── overview/                      ← project context, architecture, roadmap
│   ├── PROJECT.md                 ← hackathon context, goals, DNA
│   ├── ARCHITECTURE.md            ← system-level data flow, components
│   └── ROADMAP.md                 ← phases, timeline, status
├── services/
│   ├── program/                   ← Anchor smart contract (deep docs)
│   │   ├── README.md              ← purpose, PDA overview, key concepts
│   │   ├── ARCHITECTURE.md        ← account model, PDA seeds, state
│   │   ├── INSTRUCTIONS.md        ← 23 instructions: accounts, args, logic
│   │   ├── CONSTANTS.md           ← seeds, enums, config, errors, StatKey
│   │   ├── PREDICATES.md          ← canonical baseline, outcome, and sequence rules
│   │   ├── INVARIANTS.md          ← security, accounting, threat models, test IDs
│   │   ├── MIGRATION.md           ← account versions, lengths, IDL and deployment strategy
│   │   ├── BUILD.md               ← build, test, debug
│   │   └── DEPLOY.md              ← deploy to devnet/mainnet via Docker
│   ├── relayer/                   ← durable CLOB and off-chain crank
│   │   ├── README.md              ← purpose, runtime modes, current state
│   │   ├── ARCHITECTURE.md        ← application/domain/infrastructure boundaries
│   │   ├── API.md                 ← WebSocket, CLOB, and test-control protocol
│   │   ├── STREAMS.md             ← TxLINE auth, SSE parsing, reconnect behavior
│   │   ├── TRIGGERS.md            ← event and timeout market rules
│   │   ├── SETTLEMENT.md          ← fill recovery and proof resolution
│   │   └── BUILD.md               ← Docker build, run, and diagnostics
│   └── frontend/                  ← Vite/React live CLOB UI
│       └── README.md              ← live trading components and runtime state
├── integration/                   ← cross-service docs
│   ├── DATA-FLOW.md               ← end-to-end: TxLINE → relayer → chain → UI
│   ├── DEPENDENCIES.md            ← tech stack, versions, dep graph
│   └── ENVIRONMENT.md             ← program IDs, endpoints, env vars
└── operations/                    ← how-to guides
    ├── WORKFLOWS.md               ← deploy, add market definition, debug
    ├── STRUCTURE.md               ← full file tree
    └── TROUBLESHOOTING.md         ← error codes, fixes, debug commands
```

### Reading Order for New Agents

```
AGENTS.md → overview/PROJECT.md → overview/ARCHITECTURE.md → services/program/README.md
```

### Graph Metadata

All docs carry YAML frontmatter (`id`, `type`, `service`, `depends_on`, `related_to`, `tags`) for graph-based navigation and dependency tracking.

---

## Network Config (Devnet)

| Component | Address |
|-----------|---------|
| KickTick program | `LLQr8aHZrYMCGyncFVK1hnxXbPCFKxSrANuEBguCgND` |
| TxOracle program | `6pW64gN1s2uqjHkn1unFeEjAwJkPGHoppGvS715wyP2J` |
| TxL mint (Token-2022) | `4Zao8ocPhmMgq7PdsYWyxvqySMGx7xb9cMftPMkEokRG` |
| USDC collateral mint (Token) | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` |
| RPC | `https://api.devnet.solana.com` |
| TxLINE API | `https://txline-dev.txodds.com` |

---

## Command Cheat Sheet

```bash
# Scripts
./scripts/build.sh [all|contracts|frontend|relayer] [dev|prod]  # Docker build
./scripts/deploy.sh [devnet|mainnet] [priority_fee]              # Docker deploy

# Run services through Docker wrappers
./scripts/run.sh contracts             # Contracts diagnostics container
./scripts/run.sh relayer               # Full relayer runtime on :8080
./scripts/run.sh frontend              # Frontend on :3000
./scripts/run.sh all -d                # All services, detached
./scripts/run.sh test-runner           # JSON-wallet CLOB smoke runner
```
