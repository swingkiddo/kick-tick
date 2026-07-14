import Database from "better-sqlite3";
import type { MarketRecord } from "../domain/markets";
import type { MatchRecord } from "../domain/matches";
import type { Fill, FillStatus } from "../domain/settlement/types";
import { openClobDatabase } from "./persistence/database";
import {
  FixtureCursor,
  CleanupActionType,
  CleanupIntent,
  CleanupStatus,
  MarketActionRecord,
  MarketActionStatus,
  SettlementProofRecord,
  OrderStatus,
  StoredOrder,
} from "./types";

type Row = Record<string, unknown>;
const bigint = (value: unknown): bigint => BigInt(String(value));
const number = (value: unknown): number => Number(value);

function asOrder(row: Row): StoredOrder {
  const payload = JSON.parse(String(row.payload_json)) as StoredOrder;
  return {
    ...payload, id: String(row.id), signature: String(row.signature),
    original_quantity: bigint(row.original_quantity), remaining_quantity: bigint(row.remaining_quantity),
    pending_quantity: bigint(row.pending_quantity), status: String(row.status) as OrderStatus,
    priority_at: number(row.priority_at), created_at: number(row.created_at), updated_at: number(row.updated_at),
  };
}

function asFill(row: Row): Fill {
  return {
    id: String(row.id), market: String(row.market), market_sequence: bigint(row.market_sequence),
    kind: String(row.kind) as Fill["kind"], maker_order_ids: JSON.parse(String(row.maker_order_ids)),
    taker_order_ids: JSON.parse(String(row.taker_order_ids)), buyer: row.buyer ? String(row.buyer) : undefined,
    seller: row.seller ? String(row.seller) : undefined, outcome_index: row.outcome_index === null ? undefined : number(row.outcome_index),
    prices_bps: JSON.parse(String(row.prices_bps)), quantity: bigint(row.quantity), status: String(row.status) as FillStatus,
    tx_signature: row.tx_signature ? String(row.tx_signature) : undefined, error: row.error ? String(row.error) : undefined,
    created_at: number(row.created_at), updated_at: number(row.updated_at),
  };
}

function asMarket(row: Row): MarketRecord {
  return {
    market: String(row.market), fixture_id: String(row.fixture_id), market_type: String(row.market_type), market_seq: String(row.market_seq),
    outcome_count: number(row.outcome_count), expires_at: number(row.expires_at), state: String(row.state) as MarketRecord["state"],
    chain_fill_sequence: bigint(row.chain_fill_sequence), created_at: number(row.created_at), updated_at: number(row.updated_at),
  };
}

function asMarketAction(row: Row): MarketActionRecord {
  return {
    id: String(row.id), fixture_id: String(row.fixture_id), market: String(row.market),
    action_type: String(row.action_type) as MarketActionRecord["action_type"],
    settlement_sequence: row.settlement_sequence === null ? undefined : number(row.settlement_sequence),
    payload_json: String(row.payload_json), status: String(row.status) as MarketActionStatus,
    attempts: number(row.attempts), error: row.error ? String(row.error) : undefined,
    created_at: number(row.created_at), updated_at: number(row.updated_at),
  };
}

function asCleanupIntent(row: Row): CleanupIntent {
  return {
    id: String(row.id), order_id: String(row.order_id), order_pda: String(row.order_pda),
    market: String(row.market), owner: String(row.owner), action_type: String(row.action_type) as CleanupActionType,
    status: String(row.status) as CleanupStatus, tx_signature: row.tx_signature ? String(row.tx_signature) : undefined,
    attempts: number(row.attempts), error: row.error ? String(row.error) : undefined,
    created_at: number(row.created_at), updated_at: number(row.updated_at),
  };
}

function asMatch(row: Row): MatchRecord {
  return {
    fixture_id: String(row.fixture_id),
    match: String(row.match),
    status: String(row.status),
    home_team: String(row.home_team),
    away_team: String(row.away_team),
    competition_id: number(row.competition_id),
    created_at: number(row.created_at),
    updated_at: number(row.updated_at),
    onchain_seen_at: number(row.onchain_seen_at),
  };
}

/** SQLite is the durable source of order reservations. Quantity fields intentionally remain TEXT to avoid JS number loss. */
export class ClobStore {
  readonly db: Database.Database;

  constructor(file: string) {
    this.db = openClobDatabase(file);
  }

  close(): void { this.db.close(); }

  clearForTest(): void {
    this.db.transaction(() => {
      this.db.exec("DELETE FROM order_cleanup; DELETE FROM settlement_proofs; DELETE FROM market_actions; DELETE FROM fills; DELETE FROM orders; DELETE FROM nonces; DELETE FROM fixture_cursors; DELETE FROM markets; DELETE FROM matches;");
    })();
  }

  upsertMarket(market: Omit<MarketRecord, "chain_fill_sequence" | "created_at" | "updated_at"> & { chain_fill_sequence?: bigint }): void {
    const now = Date.now();
    this.db.prepare(`INSERT INTO markets (market,fixture_id,market_type,market_seq,outcome_count,expires_at,state,chain_fill_sequence,created_at,updated_at)
      VALUES (@market,@fixture_id,@market_type,@market_seq,@outcome_count,@expires_at,@state,@chain_fill_sequence,@now,@now)
      ON CONFLICT(market) DO UPDATE SET fixture_id=excluded.fixture_id, market_type=excluded.market_type, market_seq=excluded.market_seq,
      outcome_count=excluded.outcome_count, expires_at=excluded.expires_at, state=excluded.state, updated_at=excluded.updated_at`).run({
      ...market, chain_fill_sequence: String(market.chain_fill_sequence ?? 0n), now,
    });
  }

  getMarket(market: string): MarketRecord | undefined {
    const row = this.db.prepare("SELECT * FROM markets WHERE market = ?").get(market) as Row | undefined;
    return row ? asMarket(row) : undefined;
  }

  listMarkets(states?: MarketRecord["state"][]): MarketRecord[] {
    const rows = states?.length
      ? this.db.prepare(`SELECT * FROM markets WHERE state IN (${states.map(() => "?").join(",")}) ORDER BY expires_at`).all(...states)
      : this.db.prepare("SELECT * FROM markets ORDER BY expires_at").all();
    return (rows as Row[]).map(asMarket);
  }

  upsertMatch(match: Omit<MatchRecord, "created_at" | "updated_at" | "onchain_seen_at"> & { created_at?: number }): void {
    const now = Date.now();
    this.db.prepare(`INSERT INTO matches (fixture_id,match,status,home_team,away_team,competition_id,created_at,updated_at,onchain_seen_at)
      VALUES (@fixture_id,@match,@status,@home_team,@away_team,@competition_id,@created_at,@now,@now)
      ON CONFLICT(fixture_id) DO UPDATE SET match=excluded.match, status=excluded.status,
      home_team=excluded.home_team, away_team=excluded.away_team, competition_id=excluded.competition_id,
      updated_at=excluded.updated_at, onchain_seen_at=excluded.onchain_seen_at`).run({
      ...match, created_at: match.created_at ?? now, now,
    });
  }

  getMatch(fixtureId: string): MatchRecord | undefined {
    const row = this.db.prepare("SELECT * FROM matches WHERE fixture_id=?").get(fixtureId) as Row | undefined;
    return row ? asMatch(row) : undefined;
  }

  listMatches(): MatchRecord[] {
    return (this.db.prepare("SELECT * FROM matches ORDER BY fixture_id").all() as Row[]).map(asMatch);
  }

  getFixtureCursor(fixtureId: string): FixtureCursor | undefined {
    const row = this.db.prepare("SELECT * FROM fixture_cursors WHERE fixture_id=?").get(fixtureId) as Row | undefined;
    return row ? { fixture_id: String(row.fixture_id), last_seq: number(row.last_seq), updated_at: number(row.updated_at) } : undefined;
  }

  /** Advances only, making duplicate and stale SSE messages harmless across restarts. */
  advanceFixtureCursor(fixtureId: string, sequence: number): boolean {
    const now = Date.now();
    const result = this.db.prepare(`INSERT INTO fixture_cursors(fixture_id,last_seq,updated_at) VALUES (?,?,?)
      ON CONFLICT(fixture_id) DO UPDATE SET last_seq=excluded.last_seq, updated_at=excluded.updated_at
      WHERE excluded.last_seq > fixture_cursors.last_seq`).run(fixtureId, sequence, now);
    return result.changes === 1;
  }

  insertMarketAction(action: Omit<MarketActionRecord, "attempts" | "created_at" | "updated_at" | "error"> & { attempts?: number; error?: string }): void {
    const now = Date.now();
    this.db.prepare(`INSERT INTO market_actions(id,fixture_id,market,action_type,settlement_sequence,payload_json,status,attempts,error,created_at,updated_at)
      VALUES (@id,@fixture_id,@market,@action_type,@settlement_sequence,@payload_json,@status,@attempts,@error,@now,@now)`).run({
      ...action, settlement_sequence: action.settlement_sequence ?? null,
      attempts: action.attempts ?? 0, error: action.error ?? null, now,
    });
  }

  getMarketAction(id: string): MarketActionRecord | undefined {
    const row = this.db.prepare("SELECT * FROM market_actions WHERE id=?").get(id) as Row | undefined;
    return row ? asMarketAction(row) : undefined;
  }

  listMarketActions(statuses: MarketActionStatus[] = ["PENDING", "RUNNING", "BLOCKED", "FAILED"]): MarketActionRecord[] {
    const rows = this.db.prepare(`SELECT * FROM market_actions WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY created_at, id`).all(...statuses) as Row[];
    return rows.map(asMarketAction);
  }

  markMarketActionRunning(id: string): void {
    this.db.prepare("UPDATE market_actions SET status='RUNNING', attempts=attempts+1, updated_at=?, error=NULL WHERE id=?").run(Date.now(), id);
  }

  requeueMarketAction(id: string): void {
    this.db.prepare("UPDATE market_actions SET status='PENDING', error=NULL, updated_at=? WHERE id=?").run(Date.now(), id);
  }

  updateMarketAction(id: string, status: Exclude<MarketActionStatus, "RUNNING">, error?: string): void {
    this.db.prepare("UPDATE market_actions SET status=?, error=?, updated_at=? WHERE id=?").run(status, error ?? null, Date.now(), id);
  }

  getSettlementProof(
    fixtureId: number,
    settlementSequence: number,
    statKeys: readonly number[],
  ): SettlementProofRecord | undefined {
    return this.db.prepare(
      "SELECT * FROM settlement_proofs WHERE fixture_id=? AND settlement_sequence=? AND proof_version='v3' AND stat_keys=?",
    ).get(String(fixtureId), settlementSequence, statKeys.join(",")) as SettlementProofRecord | undefined;
  }

  persistSettlementProof(record: Omit<SettlementProofRecord, "created_at">): SettlementProofRecord {
    this.db.prepare(`INSERT INTO settlement_proofs
      (fixture_id,settlement_sequence,proof_version,stat_keys,payload_digest,payload_json,created_at)
      VALUES (@fixture_id,@settlement_sequence,@proof_version,@stat_keys,@payload_digest,@payload_json,@created_at)
      ON CONFLICT(fixture_id,settlement_sequence,proof_version,stat_keys) DO NOTHING`).run({
      ...record,
      created_at: Date.now(),
    });
    const stored = this.getSettlementProof(
      Number(record.fixture_id),
      record.settlement_sequence,
      record.stat_keys.split(",").map(Number),
    );
    if (!stored) throw new Error("failed to persist settlement proof identity");
    if (stored.payload_digest !== record.payload_digest || stored.payload_json !== record.payload_json) {
      throw new Error(
        `settlement proof identity changed for fixture=${record.fixture_id} seq=${record.settlement_sequence}`,
      );
    }
    return stored;
  }

  insertOrder(order: StoredOrder): void {
    this.db.transaction(() => {
      this.db.prepare("INSERT INTO nonces(owner,nonce,kind,created_at) VALUES (?,?,?,?)").run(order.owner, order.nonce, "ORDER", Date.now());
      this.db.prepare(`INSERT INTO orders (id,market,owner,signature,version,network,program_id,side,outcome_index,price_bps,nonce,original_quantity,remaining_quantity,pending_quantity,order_pda,create_tx_signature,status,priority_at,created_at,updated_at,payload_json)
        VALUES (@id,@market,@owner,@signature,@version,@network,@program_id,@side,@outcome_index,@price_bps,@nonce,@original_quantity,@remaining_quantity,@pending_quantity,@order_pda,@create_tx_signature,@status,@priority_at,@created_at,@updated_at,@payload_json)`).run({
        ...order, original_quantity: String(order.original_quantity), remaining_quantity: String(order.remaining_quantity), pending_quantity: String(order.pending_quantity), payload_json: JSON.stringify({
          version: order.version, network: order.network, program_id: order.program_id, market: order.market, owner: order.owner, side: order.side,
          outcome_index: order.outcome_index, price_bps: order.price_bps, quantity: order.quantity, nonce: order.nonce, order_pda: order.order_pda, create_tx_signature: order.create_tx_signature,
        }),
      });
    })();
  }

  getOrder(id: string): StoredOrder | undefined {
    const row = this.db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as Row | undefined;
    return row ? asOrder(row) : undefined;
  }

  listOpenOrders(market?: string): StoredOrder[] {
    const query = market
      ? this.db.prepare("SELECT * FROM orders WHERE market = ? AND status IN ('OPEN','PARTIAL') ORDER BY priority_at, id")
      : this.db.prepare("SELECT * FROM orders WHERE status IN ('OPEN','PARTIAL') ORDER BY priority_at, id");
    const rows = (market ? query.all(market) : query.all()) as Row[];
    return rows.map(asOrder);
  }

  listFilledOrders(market?: string): StoredOrder[] {
    const query = market
      ? this.db.prepare("SELECT * FROM orders WHERE market = ? AND status = 'FILLED' ORDER BY updated_at, id")
      : this.db.prepare("SELECT * FROM orders WHERE status = 'FILLED' ORDER BY updated_at, id");
    const rows = (market ? query.all(market) : query.all()) as Row[];
    return rows.map(asOrder);
  }

  /** Orders that still count as active on chain, including durable cleanup in flight. */
  listActiveOnChainOrders(): StoredOrder[] {
    return (this.db.prepare("SELECT * FROM orders WHERE status IN ('OPEN','PARTIAL','CLEANUP_PENDING') ORDER BY market,owner,priority_at,id").all() as Row[]).map(asOrder);
  }

  listOwnerOrders(owner: string, market?: string): StoredOrder[] {
    const rows = market
      ? this.db.prepare("SELECT * FROM orders WHERE owner = ? AND market = ? ORDER BY created_at DESC").all(owner, market)
      : this.db.prepare("SELECT * FROM orders WHERE owner = ? ORDER BY created_at DESC").all(owner);
    return (rows as Row[]).map(asOrder);
  }

  cancelOrder(id: string, owner?: string, status: OrderStatus = "CANCELLED"): boolean {
    const result = owner
      ? this.db.prepare("UPDATE orders SET status=?, updated_at=? WHERE id=? AND owner=? AND status IN ('OPEN','PARTIAL') AND pending_quantity='0'").run(status, Date.now(), id, owner)
      : this.db.prepare("UPDATE orders SET status=?, updated_at=? WHERE id=? AND status IN ('OPEN','PARTIAL') AND pending_quantity='0'").run(status, Date.now(), id);
    return result.changes === 1;
  }

  createCleanupIntent(order: StoredOrder, actionType: CleanupActionType): CleanupIntent {
    const id = `${actionType}:${order.order_pda}`;
    const pendingStatus: OrderStatus = "CLEANUP_PENDING";
    const now = Date.now();
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO order_cleanup(id,order_id,order_pda,market,owner,action_type,status,attempts,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'PENDING',0,?,?) ON CONFLICT(id) DO NOTHING`).run(
        id, order.id, order.order_pda, order.market, order.owner, actionType, now, now,
      );
      if (actionType === "MARKET_TERMINAL") {
        this.db.prepare("UPDATE orders SET status=?, updated_at=? WHERE id=? AND status IN ('OPEN','PARTIAL')").run(pendingStatus, now, order.id);
      }
    })();
    return this.getCleanupIntent(id)!;
  }

  getCleanupIntent(id: string): CleanupIntent | undefined {
    const row = this.db.prepare("SELECT * FROM order_cleanup WHERE id=?").get(id) as Row | undefined;
    return row ? asCleanupIntent(row) : undefined;
  }

  listCleanupIntents(statuses: CleanupStatus[] = ["PENDING", "RUNNING", "FAILED"], market?: string): CleanupIntent[] {
    const placeholders = statuses.map(() => "?").join(",");
    const rows = market
      ? this.db.prepare(`SELECT * FROM order_cleanup WHERE status IN (${placeholders}) AND market=? ORDER BY created_at,id`).all(...statuses, market)
      : this.db.prepare(`SELECT * FROM order_cleanup WHERE status IN (${placeholders}) ORDER BY created_at,id`).all(...statuses);
    return (rows as Row[]).map(asCleanupIntent);
  }

  markCleanupRunning(id: string): void {
    this.db.prepare("UPDATE order_cleanup SET status='RUNNING',attempts=attempts+1,error=NULL,updated_at=? WHERE id=?").run(Date.now(), id);
  }

  confirmCleanup(id: string, signature?: string): void {
    this.db.transaction(() => {
      const intent = this.getCleanupIntent(id);
      if (!intent || intent.status === "CONFIRMED") return;
      const orderStatus: OrderStatus = intent.action_type === "FILLED" ? "FILLED" : "CANCELLED";
      this.db.prepare("UPDATE order_cleanup SET status='CONFIRMED',tx_signature=COALESCE(?,tx_signature),error=NULL,updated_at=? WHERE id=?").run(signature ?? null, Date.now(), id);
      this.db.prepare("UPDATE orders SET status=?,pending_quantity='0',updated_at=? WHERE id=?").run(orderStatus, Date.now(), intent.order_id);
    })();
  }

  failCleanup(id: string, error: string): void {
    this.db.prepare("UPDATE order_cleanup SET status='FAILED',error=?,updated_at=? WHERE id=?").run(error, Date.now(), id);
  }

  consumeNonce(owner: string, nonce: string, kind: "CANCELLATION"): void {
    this.db.prepare("INSERT INTO nonces(owner,nonce,kind,created_at) VALUES (?,?,?,?)").run(owner, nonce, kind, Date.now());
  }

  /** Atomically reserves order quantities and records a durable fill before chain submission. */
  reserveFill(fill: Fill, quantities: ReadonlyMap<string, bigint>): void {
    this.db.transaction(() => {
      const nextSequence = this.nextFillSequence(fill.market);
      if (nextSequence === undefined) throw new Error(`market ${fill.market} has an unresolved fill`);
      if (fill.market_sequence !== nextSequence) {
        throw new Error(`fill ${fill.id} sequence ${fill.market_sequence} is stale; expected ${nextSequence}`);
      }
      for (const [id, quantity] of quantities) {
        const order = this.getOrder(id);
        if (!order || !["OPEN", "PARTIAL"].includes(order.status) || order.remaining_quantity - order.pending_quantity < quantity) throw new Error(`cannot reserve order ${id}`);
        this.db.prepare("UPDATE orders SET pending_quantity=?, updated_at=? WHERE id=?").run(String(order.pending_quantity + quantity), Date.now(), id);
      }
      this.db.prepare(`INSERT INTO fills (id,market,market_sequence,kind,maker_order_ids,taker_order_ids,buyer,seller,outcome_index,prices_bps,quantity,status,created_at,updated_at)
        VALUES (@id,@market,@market_sequence,@kind,@maker_order_ids,@taker_order_ids,@buyer,@seller,@outcome_index,@prices_bps,@quantity,@status,@created_at,@updated_at)`).run({
        ...fill, market_sequence: String(fill.market_sequence), maker_order_ids: JSON.stringify(fill.maker_order_ids), taker_order_ids: JSON.stringify(fill.taker_order_ids),
        prices_bps: JSON.stringify(fill.prices_bps), quantity: String(fill.quantity), buyer: fill.buyer ?? null, seller: fill.seller ?? null,
        outcome_index: fill.outcome_index ?? null,
      });
    })();
  }

  markFillSubmitted(id: string, signature: string): void { this.updateFill(id, "SUBMITTED", signature); }
  markFillUnknown(id: string, error: string): void { this.updateFill(id, "UNKNOWN", undefined, error); }
  markFillFailed(id: string, error: string): void { this.updateFill(id, "FAILED_RETRYABLE", undefined, error); }

  /** Releases a fill that can never be accepted because its market is closed. */
  cancelFill(id: string, error: string): void {
    this.db.transaction(() => {
      const fill = this.getFill(id);
      if (!fill || fill.status === "CONFIRMED" || fill.status === "FAILED_FINAL") return;
      for (const orderId of new Set([...fill.maker_order_ids, ...fill.taker_order_ids])) {
        const order = this.getOrder(orderId);
        if (!order) throw new Error(`fill ${id} refers to missing order ${orderId}`);
        if (order.pending_quantity < fill.quantity) throw new Error(`fill ${id} is not reserved on order ${orderId}`);
        this.db.prepare("UPDATE orders SET pending_quantity=?, updated_at=? WHERE id=?").run(
          String(order.pending_quantity - fill.quantity), Date.now(), orderId,
        );
      }
      this.updateFill(id, "FAILED_FINAL", undefined, error);
    })();
  }

  confirmFill(id: string): void {
    this.db.transaction(() => {
      const fill = this.getFill(id);
      if (!fill || fill.status === "CONFIRMED") return;
      if (!["MATCHED", "SUBMITTED", "UNKNOWN", "FAILED_RETRYABLE"].includes(fill.status)) {
        throw new Error(`cannot confirm fill ${id} from ${fill.status}`);
      }
      const market = this.getMarket(fill.market);
      if (!market) throw new Error(`fill ${id} refers to missing market ${fill.market}`);
      if (market.chain_fill_sequence !== fill.market_sequence) {
        throw new Error(`cannot confirm fill ${id} sequence ${fill.market_sequence}; local market expects ${market.chain_fill_sequence}`);
      }
      const ids = [...fill.maker_order_ids, ...fill.taker_order_ids];
      const uniqueIds = [...new Set(ids)];
      for (const orderId of uniqueIds) {
        const row = this.getOrder(orderId);
        if (!row) throw new Error(`fill ${id} refers to missing order ${orderId}`);
        const next = row.remaining_quantity - fill.quantity;
        if (next < 0n) throw new Error(`fill ${id} exceeds remaining quantity for ${orderId}`);
        if (row.pending_quantity < fill.quantity) throw new Error(`fill ${id} is not reserved on order ${orderId}`);
        const pending = row.pending_quantity - fill.quantity;
        this.db.prepare("UPDATE orders SET remaining_quantity=?, pending_quantity=?, status=?, updated_at=? WHERE id=?").run(
          String(next), String(pending), next === 0n ? "FILLED" : "PARTIAL", Date.now(), orderId,
        );
      }
      this.updateFill(id, "CONFIRMED");
      this.db.prepare("UPDATE markets SET chain_fill_sequence=?, updated_at=? WHERE market=?").run(
        String(fill.market_sequence + 1n), Date.now(), fill.market,
      );
    })();
  }

  /** Releases a fill only after its chain submission is known not to have landed. */
  releaseFill(id: string, error: string): void {
    this.db.transaction(() => {
      const fill = this.getFill(id);
      if (!fill || fill.status === "CONFIRMED" || fill.status === "FAILED_FINAL") return;
      for (const orderId of new Set([...fill.maker_order_ids, ...fill.taker_order_ids])) {
        const order = this.getOrder(orderId);
        if (!order) throw new Error(`fill ${id} refers to missing order ${orderId}`);
        if (order.pending_quantity < fill.quantity) throw new Error(`fill ${id} is not reserved on order ${orderId}`);
        this.db.prepare("UPDATE orders SET pending_quantity=?, updated_at=? WHERE id=?").run(
          String(order.pending_quantity - fill.quantity), Date.now(), orderId,
        );
      }
      this.updateFill(id, "FAILED_FINAL", undefined, error);
    })();
  }

  getFill(id: string): Fill | undefined {
    const row = this.db.prepare("SELECT * FROM fills WHERE id=?").get(id) as Row | undefined;
    return row ? asFill(row) : undefined;
  }

  listPendingFills(market?: string): Fill[] {
    const rows = market
      ? this.db.prepare("SELECT * FROM fills WHERE market=? AND status IN ('MATCHED','SUBMITTED','UNKNOWN','FAILED_RETRYABLE') ORDER BY market_sequence").all(market)
      : this.db.prepare("SELECT * FROM fills WHERE status IN ('MATCHED','SUBMITTED','UNKNOWN','FAILED_RETRYABLE') ORDER BY market, market_sequence").all();
    return (rows as Row[]).map(asFill);
  }

  /** Returns the next contiguous sequence, or blocks matching behind an unresolved submission. */
  nextFillSequence(marketAddress: string): bigint | undefined {
    const market = this.getMarket(marketAddress);
    if (!market) throw new Error(`unknown market ${marketAddress}`);
    const fills = (this.db.prepare(`SELECT market_sequence,status FROM fills
      WHERE market=? AND status IN ('MATCHED','SUBMITTED','UNKNOWN','FAILED_RETRYABLE')
      ORDER BY market_sequence`).all(marketAddress) as Row[]);
    if (!fills.length) return market.chain_fill_sequence;
    const sequence = bigint(fills[0].market_sequence);
    if (sequence !== market.chain_fill_sequence) {
      throw new Error(`market ${marketAddress} has unresolved sequence ${sequence}; expected ${market.chain_fill_sequence}`);
    }
    if (fills.length > 1) throw new Error(`market ${marketAddress} has multiple active fills`);
    return undefined;
  }

  private updateFill(id: string, status: FillStatus, txSignature?: string, error?: string): void {
    this.db.prepare("UPDATE fills SET status=?, tx_signature=COALESCE(?,tx_signature), error=COALESCE(?,error), updated_at=? WHERE id=?").run(status, txSignature ?? null, error ?? null, Date.now(), id);
  }
}
