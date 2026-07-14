export const PRICE_SCALE_BPS = 10_000;
export const PRICE_TICK_BPS = 100;
export const MIN_PRICE_BPS = 100;
export const MAX_PRICE_BPS = 9_900;
export const MIN_TRADE_QUANTITY = 100n;

export type OrderSide = "BUY" | "SELL";
export type OrderStatus = "OPEN" | "PARTIAL" | "FILLED" | "CLEANUP_PENDING" | "CANCELLED" | "FAILED" | "REJECTED";
export type { Fill, FillStatus } from "../domain/settlement/types";
export type { MarketRecord, MarketState } from "../domain/markets";
export type { MatchRecord } from "../domain/matches";

export interface OrderPayload {
  version: 1;
  network: string;
  program_id: string;
  market: string;
  owner: string;
  side: OrderSide;
  outcome_index: number;
  price_bps: number;
  quantity: string;
  nonce: string;
  order_pda: string;
  create_tx_signature: string;
}

export interface SignedOrder {
  payload: OrderPayload;
  /** Base64-encoded Ed25519 detached signature over canonicalOrderMessage(payload). */
  signature: string;
}

export interface CancellationPayload {
  version: 1;
  network: string;
  program_id: string;
  owner: string;
  order_id: string;
  nonce: string;
  expires_at: number;
  order_pda: string;
  cancel_tx_signature: string;
}

export interface SignedCancellation {
  payload: CancellationPayload;
  signature: string;
}

export interface StoredOrder extends OrderPayload {
  id: string;
  signature: string;
  original_quantity: bigint;
  remaining_quantity: bigint;
  pending_quantity: bigint;
  status: OrderStatus;
  priority_at: number;
  created_at: number;
  updated_at: number;
}

export type CleanupActionType = "MARKET_TERMINAL" | "FILLED";
export type CleanupStatus = "PENDING" | "RUNNING" | "CONFIRMED" | "FAILED";

export interface CleanupIntent {
  id: string;
  order_id: string;
  order_pda: string;
  market: string;
  owner: string;
  action_type: CleanupActionType;
  status: CleanupStatus;
  tx_signature?: string;
  attempts: number;
  error?: string;
  created_at: number;
  updated_at: number;
}

/** Last safely processed TxLINE score sequence for a fixture. */
export interface FixtureCursor {
  fixture_id: string;
  last_seq: number;
  updated_at: number;
}

/** Durable relayer intent. A process restart must never erase a required lifecycle step. */
export type MarketActionStatus = "PENDING" | "RUNNING" | "CONFIRMED" | "BLOCKED" | "FAILED";

export interface MarketActionRecord {
  id: string;
  fixture_id: string;
  market: string;
  action_type: "OPEN" | "RESOLVE_ONCHAIN" | "RESOLVE_OFFCHAIN" | "CONFIRM";
  /** Exact TxLINE sequence selected before proof gathering. Null means no safe boundary was observed. */
  settlement_sequence?: number;
  payload_json: string;
  status: MarketActionStatus;
  attempts: number;
  error?: string;
  created_at: number;
  updated_at: number;
}

export interface SettlementProofRecord {
  fixture_id: string;
  settlement_sequence: number;
  proof_version: "v3";
  stat_keys: string;
  payload_digest: string;
  payload_json: string;
  created_at: number;
}
