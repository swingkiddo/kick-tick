import { ClobStore } from "./store";
import { MatchingEngine } from "./matching-engine";

export interface ChainFillReader {
  /** Returns the next fill sequence expected by the market account. */
  getNextFillSequence(market: string): Promise<bigint>;
  /** Reads the strict current Position layout; undefined means the PDA is absent. */
  getPositionActiveOrders(market: string, owner: string): Promise<number | undefined>;
  getMarketState?(market: string): Promise<"OPEN" | "LOCKING" | "LOCKED" | "RESOLVED" | "VOIDED">;
}

export interface ActiveOrderMismatch {
  market: string;
  owner: string;
  local: number;
  onChain: number | undefined;
}

/** Restores books and makes ambiguous submissions explicit instead of replaying them blindly. */
export class ClobRecovery {
  constructor(private readonly store: ClobStore, private readonly engine: MatchingEngine) {}

  async recover(chain: ChainFillReader): Promise<{ restored_orders: number; confirmed_fills: string[]; retry_fills: string[]; active_order_mismatches: ActiveOrderMismatch[] }> {
    const restored_orders = this.engine.reconstruct().size;
    const confirmed_fills: string[] = [];
    const retry_fills: string[] = [];
    for (const fill of this.store.listPendingFills()) {
      const next = await chain.getNextFillSequence(fill.market);
      // A chain sequence after ours proves this fill applied (fills are serialized per market).
      if (next > fill.market_sequence) {
        this.store.confirmFill(fill.id);
        confirmed_fills.push(fill.id);
        continue;
      }
      if (next < fill.market_sequence) {
        throw new Error(`market ${fill.market} fill sequence regressed to ${next} before fill ${fill.id}`);
      }
      const market = this.store.getMarket(fill.market);
      const nowSeconds = Math.floor(Date.now() / 1000);
      const chainState = market && chain.getMarketState ? await chain.getMarketState(fill.market) : market?.state;
      if (!market || (chainState !== undefined && chainState !== "OPEN") || nowSeconds >= market.expires_at) {
        const reason = !market
          ? `fill ${fill.id} cancelled during recovery: market is missing`
          : `fill ${fill.id} cancelled during recovery: market is ${chainState ?? market.state}${nowSeconds >= market.expires_at ? " and expired" : ""}`;
        this.store.cancelFill(fill.id, reason);
        continue;
      }
      if (next === fill.market_sequence && (fill.status === "MATCHED" || fill.status === "FAILED_RETRYABLE")) {
        retry_fills.push(fill.id);
      }
    }
    const active_order_mismatches: ActiveOrderMismatch[] = [];
    const counts = new Map<string, { market: string; owner: string; local: number }>();
    for (const order of this.store.listActiveOnChainOrders()) {
      const key = `${order.market}:${order.owner}`;
      const entry = counts.get(key) ?? { market: order.market, owner: order.owner, local: 0 };
      entry.local += 1;
      counts.set(key, entry);
    }
    for (const entry of counts.values()) {
      const onChain = await chain.getPositionActiveOrders(entry.market, entry.owner);
      if (onChain !== entry.local) active_order_mismatches.push({ ...entry, onChain });
    }
    return { restored_orders, confirmed_fills, retry_fills, active_order_mismatches };
  }
}
