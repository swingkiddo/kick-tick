---
id: overview-project
type: overview
title: "Project Overview"
service: overview
depends_on: []
related_to:
  - overview-architecture
  - overview-roadmap
tags: [project, hackathon, goals]
---

# Project Overview

## Hackathon Context

- **Event:** World Cup Hackathon — Superteam × Solana, powered by TxODDS
- **Track:** Prediction Markets & Settlement ($18k USDT)
- **Deadline:** July 19, 2026

## Project DNA

Sub-minute micro prediction markets on Solana. Create + settle markets in <60s using live TxODDS oracle odds + on-chain Merkle proof settlement.

Users trade USDC-backed positions on real-time soccer events (next goal, next
corner, cards, penalties). Markets open and close in seconds and resolve via
CPI to the TxOracle program using Merkle proofs from the TxLINE data feed.

## Three Subsystems

| # | Subsystem | Dir | Language | Purpose |
|---|-----------|-----|----------|---------|
| 1 | **Anchor Program** | `kicktick/programs/kicktick/` | Rust (Anchor 1.0.0) | On-chain PDAs, CPI resolution, market accounting |
| 2 | **Relayer** | `relayer/` | Node/TS | Off-chain crank: SSE ingestion, market triggers, proof gathering, tx builder |
| 3 | **Frontend** | `frontend/` | Vite + React + Tailwind | Wallet-facing live CLOB terminal |

## Key Characteristics

- **SPL USDC collateral** — user and market vaults use the configured legacy SPL Token mint
- **CPI settlement** — `resolve_market_with_proof` calls `txoracle::validate_stat` on-chain
- **Off-chain settlement** — `resolve_market_offchain` for PenaltyShot, VARCheck (relayer sets outcome)
- **Event-driven markets** — SSE events from TxLINE trigger market creation;
  markets remain open while the outcome is uncertain, lock immediately when
  the outcome becomes determinable, and settle at the deadline otherwise

## Current Status

KickTick currently runs as an integrated devnet/MVP stack:

- the Anchor program manages SPL USDC custody, positions, signed-order
  reserves, CLOB fills, market resolution, claims, and terminal cleanup;
- the relayer consumes TxLINE data, persists markets, orders, fills, and
  lifecycle actions in SQLite, submits Solana transactions, and exposes the
  wallet-authenticated WebSocket API;
- the Vite/React frontend provides live market discovery, orderbook trading,
  portfolio state, deposits, withdrawals, and claims.

## Product Flow

1. TxLINE fixture and score updates enter the relayer through SSE.
2. A trigger opens an In-play Micro Prediction Market for a short event window.
3. Wallets sign orders; the relayer verifies, persists, and matches them.
4. Matched fills settle against on-chain collateral and positions.
5. The relayer locks the market when its outcome becomes known, or the market
   locks after its deadline.
6. Oracle-backed outcomes resolve through TxOracle CPI; permitted trusted
   market types resolve through the configured relayer.
7. Holders claim resolved shares into their UserVault and may withdraw USDC.

The current deployment target is Solana devnet. It is an MVP implementation,
not a claim of production readiness or a completed security audit.

## Network

- **Target:** Solana Devnet
- **Program IDs and endpoints:** See `integration/ENVIRONMENT.md`

## Reading Order for Agents

1. `overview/PROJECT.md` (this file)
2. `services/program/README.md` — Anchor program overview
3. `services/relayer/README.md` — Relayer overview
4. `services/frontend/README.md` — Frontend overview
5. `integration/DATA-FLOW.md` — End-to-end data flow
6. `integration/ENVIRONMENT.md` — Network config, program IDs
7. `operations/TROUBLESHOOTING.md` — Error codes, debug commands
