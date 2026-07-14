import { EventEmitter } from "events";
import { AnchorClient } from "../clients/anchor-client";
import { ClobStore } from "./store";
import type { Fill } from "../domain/settlement/types";

/** One queue per market prevents Solana account lock contention while separate markets run concurrently. */
export class FillSettlementQueue extends EventEmitter {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly queued = new Map<string, Promise<void>>();

  constructor(private readonly store: ClobStore, private readonly anchor: AnchorClient) { super(); }

  submit(fill: Fill): Promise<void> {
    const existing = this.queued.get(fill.id);
    if (existing) return existing;
    const previous = this.tails.get(fill.market) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.settle(fill));
    this.tails.set(fill.market, next);
    const queued = next.finally(() => {
      if (this.tails.get(fill.market) === next) this.tails.delete(fill.market);
      if (this.queued.get(fill.id) === queued) this.queued.delete(fill.id);
    });
    this.queued.set(fill.id, queued);
    return queued;
  }

  /** Wait until all fills already queued for a market have reached a terminal state. */
  drain(market: string): Promise<void> {
    return this.tails.get(market) ?? Promise.resolve();
  }

  /** Wait for all fills accepted before shutdown to leave the submission queues. */
  async drainAll(): Promise<void> {
    await Promise.all([...this.tails.values()].map(tail => tail.catch(() => undefined)));
  }

  private async settle(fill: Fill): Promise<void> {
    const current = this.store.getFill(fill.id);
    if (!current || !["MATCHED", "FAILED_RETRYABLE"].includes(current.status)) return;
    fill = current;
    const market = this.store.getMarket(fill.market);
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (!market || market.state !== "OPEN" || nowSeconds >= market.expires_at) {
      const reason = !market
        ? `fill ${fill.id} cancelled: market is missing`
        : `fill ${fill.id} cancelled: market is ${market.state}${nowSeconds >= market.expires_at ? " and expired" : ""}`;
      this.store.cancelFill(fill.id, reason);
      this.emit("failed", this.store.getFill(fill.id), new Error(reason));
      return;
    }

    try {
      let signature: string;
      switch (fill.kind) {
        case "DIRECT":
          if (!fill.buyer || !fill.seller) throw new Error(`direct fill ${fill.id} is missing participants`);
          signature = await this.anchor.settleClobFill(
            fill,
            this.orderPdaFor(fill, fill.buyer),
            this.orderPdaFor(fill, fill.seller),
          );
          break;
        case "MINT":
          signature = await this.anchor.settleMintFill(fill, this.ordersByOutcome(fill));
          break;
        case "MERGE":
          signature = await this.anchor.settleMergeFill(fill, this.ordersByOutcome(fill));
          break;
        default: {
          const exhaustive: never = fill.kind;
          throw new Error(`unsupported fill kind ${exhaustive}`);
        }
      }
      this.store.markFillSubmitted(fill.id, signature);
      this.store.confirmFill(fill.id);
      this.emit("confirmed", this.store.getFill(fill.id));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/MarketNotOpen|DeadlinePassed|Market is not open|Deadline passed/i.test(message)) {
        this.store.cancelFill(fill.id, message);
      } else if (/timeout|timed out|blockhash|confirm|transport|network|unknown/i.test(message)) {
        // A timeout/transport error does not prove the transaction failed. Keep the
        // reservation until reconciliation observes the market fill sequence.
        this.store.markFillUnknown(fill.id, message);
      } else if (/InvalidFillSequence|Fill sequence is not the market's next sequence/i.test(message)) {
        const next = await this.anchor.getNextFillSequence(fill.market);
        if (next > fill.market_sequence) {
          this.store.confirmFill(fill.id);
          this.emit("confirmed", this.store.getFill(fill.id));
          return;
        }
        if (next < fill.market_sequence) {
          this.store.markFillUnknown(fill.id, `${message}; chain sequence regressed to ${next}`);
          throw new Error(`market ${fill.market} fill sequence regressed to ${next} before fill ${fill.id}`);
        }
        this.store.releaseFill(fill.id, message);
      } else {
        this.store.releaseFill(fill.id, message);
      }
      this.emit("failed", this.store.getFill(fill.id), error);
      throw error;
    }
  }

  private ordersByOutcome(fill: Fill) {
    return [...fill.maker_order_ids, ...fill.taker_order_ids]
      .map(id => {
        const order = this.store.getOrder(id);
        if (!order) throw new Error(`missing ${fill.kind.toLowerCase()} order ${id}`);
        return order;
      })
      .sort((a, b) => a.outcome_index - b.outcome_index);
  }

  private orderPdaFor(fill: Fill, owner: string): string {
    for (const id of [...fill.maker_order_ids, ...fill.taker_order_ids]) {
      const order = this.store.getOrder(id);
      if (order?.owner === owner) return order.order_pda;
    }
    throw new Error(`fill ${fill.id} has no order for ${owner}`);
  }

  async reconcile(): Promise<{ confirmed: string[]; retry: string[] }> {
    const confirmed: string[] = [], retry: string[] = [];
    for (const fill of this.store.listPendingFills()) {
      if (this.queued.has(fill.id)) continue;
      const next = await this.anchor.getNextFillSequence(fill.market);
      if (next > fill.market_sequence) {
        this.store.confirmFill(fill.id);
        confirmed.push(fill.id);
      } else if (next === fill.market_sequence && (fill.status === "MATCHED" || fill.status === "FAILED_RETRYABLE")) {
        retry.push(fill.id);
      } else if (next < fill.market_sequence) {
        throw new Error(`market ${fill.market} fill sequence regressed to ${next} before fill ${fill.id}`);
      }
    }
    return { confirmed, retry };
  }

  /** Reconciles durable fills and resubmits only fills proven not to have advanced on-chain. */
  async reconcileAndRetry(): Promise<{ confirmed: string[]; retry: string[] }> {
    const result = await this.reconcile();
    await Promise.all(result.retry.map(async id => {
      const fill = this.store.getFill(id);
      if (fill) await this.submit(fill);
    }));
    return result;
  }

  /** Reconciles every ambiguous fill after the market is confirmed non-tradable. */
  async reconcileMarketForCleanup(market: string): Promise<void> {
    await this.drain(market);
    for (const fill of this.store.listPendingFills(market)) {
      const next = await this.anchor.getNextFillSequence(market);
      if (next > fill.market_sequence) {
        this.store.confirmFill(fill.id);
      } else if (next === fill.market_sequence) {
        this.store.cancelFill(fill.id, `fill ${fill.id} did not land before market-terminal cleanup`);
      } else {
        throw new Error(`market ${market} fill sequence regressed to ${next} before fill ${fill.id}`);
      }
    }
    const unresolved = this.store.listPendingFills(market);
    if (unresolved.length) throw new Error(`market ${market} still has ${unresolved.length} unresolved fill(s)`);
  }
}
