import { ClobStore } from "./store";
import type { CleanupIntent, StoredOrder } from "./types";

export interface OrderCleanupClient {
  cleanupOrder(order: StoredOrder): Promise<string>;
  closeFilledOrder(order: StoredOrder): Promise<string>;
  orderExists(orderPda: string): Promise<boolean>;
}

/** Executes durable order releases and only publishes terminal local state after chain proof. */
export class OrderCleanupProcessor {
  constructor(private readonly store: ClobStore, private readonly chain: OrderCleanupClient) {}

  enqueueMarket(market: string): CleanupIntent[] {
    const orders = this.store.listOpenOrders(market);
    const unresolved = orders.find(order => order.pending_quantity !== 0n);
    if (unresolved) throw new Error(`order ${unresolved.id} still has pending fill quantity ${unresolved.pending_quantity}`);
    return orders.map(order => this.store.createCleanupIntent(order, "MARKET_TERMINAL"));
  }

  enqueueFilled(market?: string): CleanupIntent[] {
    const orders = this.store.listFilledOrders(market);
    const inconsistent = orders.find(order => order.remaining_quantity !== 0n || order.pending_quantity !== 0n);
    if (inconsistent) {
      throw new Error(`filled order ${inconsistent.id} still has remaining or pending quantity`);
    }
    return orders.map(order => this.store.createCleanupIntent(order, "FILLED"));
  }

  async processPending(market?: string): Promise<void> {
    const failures: string[] = [];
    for (const intent of this.store.listCleanupIntents(["PENDING", "RUNNING", "FAILED"], market)) {
      try {
        await this.process(intent);
      } catch (error) {
        failures.push(`${intent.order_id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (failures.length) throw new Error(`order cleanup failed: ${failures.join("; ")}`);
  }

  private async process(intent: CleanupIntent): Promise<void> {
    const order = this.store.getOrder(intent.order_id);
    if (!order) {
      this.store.failCleanup(intent.id, `local order ${intent.order_id} is missing`);
      return;
    }
    this.store.markCleanupRunning(intent.id);
    try {
      if (order.pending_quantity !== 0n) {
        throw new Error(`order ${order.id} still has pending fill quantity ${order.pending_quantity}`);
      }
      // Both program instructions close OrderAccount. Absence proves the release
      // already committed and makes restart recovery idempotent.
      if (!(await this.chain.orderExists(intent.order_pda))) {
        this.store.confirmCleanup(intent.id);
        return;
      }
      if (intent.action_type === "FILLED" && order.status !== "FILLED") {
        throw new Error(`filled-order cleanup ${intent.id} refers to ${order.status} order ${order.id}`);
      }
      const signature = intent.action_type === "FILLED"
        ? await this.chain.closeFilledOrder(order)
        : await this.chain.cleanupOrder(order);
      if (await this.chain.orderExists(intent.order_pda)) {
        throw new Error(`order ${intent.order_pda} still exists after confirmed cleanup ${signature}`);
      }
      this.store.confirmCleanup(intent.id, signature);
    } catch (error) {
      this.store.failCleanup(intent.id, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

}
