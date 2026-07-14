import { createHash } from "crypto";
import { ClobStore } from "./store";
import { MIN_TRADE_QUANTITY, PRICE_SCALE_BPS, StoredOrder } from "./types";
import type { MarketRecord } from "../domain/markets";
import type { Fill } from "../domain/settlement/types";

export interface MatchResult {
  fills: Fill[];
}

const available = (order: StoredOrder): bigint => order.remaining_quantity - order.pending_quantity;
const priority = (a: StoredOrder, b: StoredOrder): number => a.priority_at - b.priority_at || a.id.localeCompare(b.id);

/**
 * Deterministic price-time matcher. Matching is deliberately synchronous: a caller
 * reserves fills in SQLite before handing them to a per-market settlement queue.
 */
export class MatchingEngine {
  constructor(private readonly store: ClobStore) {}

  reconstruct(): Map<string, StoredOrder[]> {
    const books = new Map<string, StoredOrder[]>();
    for (const order of this.store.listOpenOrders()) {
      const key = `${order.market}:${order.outcome_index}:${order.side}`;
      const book = books.get(key) ?? [];
      book.push(order);
      books.set(key, book);
    }
    for (const orders of books.values()) orders.sort(priority);
    return books;
  }

  cancel(orderId: string, owner: string): boolean { return this.store.cancelOrder(orderId, owner); }
  cancelAll(owner: string, market?: string): string[] {
    const ids: string[] = [];
    for (const order of this.store.listOwnerOrders(owner, market)) if (this.store.cancelOrder(order.id, owner)) ids.push(order.id);
    return ids;
  }

  match(market: MarketRecord, nowSeconds = Math.floor(Date.now() / 1000)): MatchResult {
    if (market.state !== "OPEN" || nowSeconds >= market.expires_at) return { fills: [] };
    const sequence = this.store.nextFillSequence(market.market);
    if (sequence === undefined) return { fills: [] };

    // The program accepts only the exact head sequence. Reserve one fill and
    // wait for confirmation before allocating the next sequence for this market.
    if (market.outcome_count !== 2) return { fills: [] };
    const orders = this.store.listOpenOrders(market.market).filter(order => available(order) > 0n);
    const direct = this.nextDirect(market, orders, sequence);
    const fill = direct ?? this.nextMint(market, orders, sequence) ?? this.nextMerge(market, orders, sequence);
    if (!fill) return { fills: [] };

    this.validateCandidate(market, fill, orders);
    const quantities = new Map<string, bigint>();
    for (const id of [...fill.maker_order_ids, ...fill.taker_order_ids]) quantities.set(id, fill.quantity);
    this.store.reserveFill(fill, quantities);
    return { fills: [fill] };
  }

  private nextDirect(market: MarketRecord, orders: StoredOrder[], sequence: bigint): Fill | undefined {
    for (let outcome = 0; outcome < 2; outcome++) {
      const buys = orders.filter(o => o.outcome_index === outcome && o.side === "BUY").sort((a, b) => b.price_bps - a.price_bps || priority(a, b));
      const sells = orders.filter(o => o.outcome_index === outcome && o.side === "SELL").sort((a, b) => a.price_bps - b.price_bps || priority(a, b));
      const pair = buys.flatMap(buy => sells.filter(sell => sell.owner !== buy.owner && buy.price_bps >= sell.price_bps).map(sell => ({ buy, sell })))[0];
      if (!pair) continue;
      const { buy, sell } = pair;
      const maker = priority(buy, sell) <= 0 ? buy : sell;
      const taker = maker.id === buy.id ? sell : buy;
      const quantity = available(buy) < available(sell) ? available(buy) : available(sell);
      if (quantity < MIN_TRADE_QUANTITY) continue;
      return this.fill({
        market: market.market, market_sequence: sequence, kind: "DIRECT", maker_order_ids: [maker.id], taker_order_ids: [taker.id],
        buyer: buy.owner, seller: sell.owner, outcome_index: outcome, prices_bps: [maker.price_bps], quantity,
      });
    }
    return undefined;
  }

  private nextMint(market: MarketRecord, orders: StoredOrder[], sequence: bigint): Fill | undefined {
    const yes = this.book(orders, 0, "BUY");
    const no = this.book(orders, 1, "BUY");
    for (const yesOrder of yes) for (const noOrder of no) {
      if (yesOrder.owner === noOrder.owner || yesOrder.price_bps + noOrder.price_bps < PRICE_SCALE_BPS) continue;
      const quantity = this.pairQuantity(yesOrder, noOrder);
      if (quantity < MIN_TRADE_QUANTITY) continue;
      const maker = priority(yesOrder, noOrder) <= 0 ? yesOrder : noOrder;
      const taker = maker.id === yesOrder.id ? noOrder : yesOrder;
      const prices = maker.outcome_index === 0
        ? [maker.price_bps, PRICE_SCALE_BPS - maker.price_bps]
        : [PRICE_SCALE_BPS - maker.price_bps, maker.price_bps];
      return this.fill({
        market: market.market, market_sequence: sequence, kind: "MINT",
        maker_order_ids: [maker.id], taker_order_ids: [taker.id], prices_bps: prices, quantity,
      });
    }
    return undefined;
  }

  private nextMerge(market: MarketRecord, orders: StoredOrder[], sequence: bigint): Fill | undefined {
    const yes = this.book(orders, 0, "SELL");
    const no = this.book(orders, 1, "SELL");
    for (const yesOrder of yes) for (const noOrder of no) {
      if (yesOrder.owner === noOrder.owner || yesOrder.price_bps + noOrder.price_bps > PRICE_SCALE_BPS) continue;
      const quantity = this.pairQuantity(yesOrder, noOrder);
      if (quantity < MIN_TRADE_QUANTITY) continue;
      const maker = priority(yesOrder, noOrder) <= 0 ? yesOrder : noOrder;
      const taker = maker.id === yesOrder.id ? noOrder : yesOrder;
      return this.fill({
        market: market.market, market_sequence: sequence, kind: "MERGE",
        maker_order_ids: [maker.id], taker_order_ids: [taker.id],
        prices_bps: [yesOrder.price_bps, noOrder.price_bps], quantity,
      });
    }
    return undefined;
  }

  private book(orders: StoredOrder[], outcome: number, side: StoredOrder["side"]): StoredOrder[] {
    const priceDirection = side === "BUY" ? -1 : 1;
    return orders.filter(order => order.outcome_index === outcome && order.side === side)
      .sort((a, b) => priceDirection * (a.price_bps - b.price_bps) || priority(a, b));
  }

  private pairQuantity(a: StoredOrder, b: StoredOrder): bigint {
    return available(a) < available(b) ? available(a) : available(b);
  }

  private validateCandidate(market: MarketRecord, fill: Fill, orders: StoredOrder[]): void {
    if (market.outcome_count !== 2 || fill.quantity < MIN_TRADE_QUANTITY) throw new Error(`invalid ${fill.kind} fill candidate`);
    const ids = [...fill.maker_order_ids, ...fill.taker_order_ids];
    const selected = ids.map(id => orders.find(order => order.id === id));
    if (ids.length !== 2 || new Set(ids).size !== 2 || selected.some(order => !order)) throw new Error(`invalid ${fill.kind} fill orders`);
    const [a, b] = selected as StoredOrder[];
    if (a.owner === b.owner || available(a) < fill.quantity || available(b) < fill.quantity) throw new Error(`invalid ${fill.kind} fill reservation`);
    if (fill.kind === "DIRECT") {
      const buy = selected.find(order => order?.side === "BUY");
      const sell = selected.find(order => order?.side === "SELL");
      if (!buy || !sell || buy.outcome_index !== sell.outcome_index || ![0, 1].includes(buy.outcome_index) || buy.price_bps < sell.price_bps) {
        throw new Error("invalid DIRECT fill crossing");
      }
      return;
    }
    const expectedSide = fill.kind === "MINT" ? "BUY" : "SELL";
    const byOutcome = selected.slice().sort((left, right) => left!.outcome_index - right!.outcome_index) as StoredOrder[];
    const sum = byOutcome[0].price_bps + byOutcome[1].price_bps;
    if (byOutcome[0].outcome_index !== 0 || byOutcome[1].outcome_index !== 1 || byOutcome.some(order => order.side !== expectedSide)) {
      throw new Error(`invalid ${fill.kind} fill outcomes`);
    }
    if ((fill.kind === "MINT" && sum < PRICE_SCALE_BPS) || (fill.kind === "MERGE" && sum > PRICE_SCALE_BPS)) {
      throw new Error(`invalid ${fill.kind} fill crossing`);
    }
  }

  private fill(fill: Omit<Fill, "id" | "status" | "created_at" | "updated_at">): Fill {
    const id = createHash("sha256").update(JSON.stringify({ ...fill, market_sequence: fill.market_sequence.toString(), quantity: fill.quantity.toString() })).digest("hex");
    const now = Date.now();
    return { ...fill, id, status: "MATCHED", created_at: now, updated_at: now };
  }
}
