import { expect } from "chai";
import { OrderCleanupProcessor } from "../src/clob/cleanup";
import { ClobLifecycle } from "../src/clob/lifecycle";
import { ClobStore } from "../src/clob/store";
import type { StoredOrder } from "../src/clob/types";

describe("durable market-terminal order cleanup", () => {
  let store: ClobStore;

  beforeEach(() => {
    store = new ClobStore(":memory:");
    store.upsertMarket({
      market: "market-1", fixture_id: "1", market_type: "GoalInWindow", market_seq: "1",
      outcome_count: 2, expires_at: 2_000_000_000, state: "LOCKED",
    });
  });

  afterEach(() => store.close());

  it("publishes CANCELLED only after the Order PDA is confirmed closed", async () => {
    store.insertOrder(order());
    let existsChecks = 0;
    const cleanup = new OrderCleanupProcessor(store, {
      cleanupOrder: async () => "cleanup-signature",
      orderExists: async () => existsChecks++ === 0,
    });

    cleanup.enqueueMarket("market-1");
    expect(store.getOrder("order-1")?.status).to.equal("CLEANUP_PENDING");

    await cleanup.processPending("market-1");

    expect(store.getOrder("order-1")?.status).to.equal("CANCELLED");
    expect(store.listCleanupIntents(["CONFIRMED"], "market-1")[0]).to.include({
      action_type: "MARKET_TERMINAL",
      tx_signature: "cleanup-signature",
    });
  });

  it("recovers an ambiguous cleanup without releasing or submitting twice", async () => {
    store.insertOrder(order());
    let submissions = 0;
    const first = new OrderCleanupProcessor(store, {
      cleanupOrder: async () => { submissions += 1; throw new Error("transport timeout"); },
      orderExists: async () => true,
    });
    first.enqueueMarket("market-1");
    await first.processPending("market-1").catch(() => undefined);

    expect(store.getOrder("order-1")?.status).to.equal("CLEANUP_PENDING");
    expect(store.listCleanupIntents(["FAILED"], "market-1")).to.have.length(1);

    const recovered = new OrderCleanupProcessor(store, {
      cleanupOrder: async () => { submissions += 1; return "must-not-submit"; },
      orderExists: async () => false,
    });
    await recovered.processPending("market-1");

    expect(submissions).to.equal(1);
    expect(store.getOrder("order-1")?.status).to.equal("CANCELLED");
  });

  it("refuses to enqueue cleanup while a fill reservation is unresolved", () => {
    store.insertOrder(order(25n));
    const cleanup = new OrderCleanupProcessor(store, {
      cleanupOrder: async () => "unexpected",
      orderExists: async () => true,
    });

    expect(() => cleanup.enqueueMarket("market-1")).to.throw("pending fill quantity 25");
    expect(store.getOrder("order-1")?.status).to.equal("OPEN");
  });

  it("reconciles fills before creating cleanup intents and preserves terminal market state", async () => {
    store.insertOrder(order());
    const calls: string[] = [];
    let existsChecks = 0;
    const cleanup = new OrderCleanupProcessor(store, {
      cleanupOrder: async () => { calls.push("cleanup"); return "signature"; },
      orderExists: async () => existsChecks++ === 0,
    });
    const lifecycle = new ClobLifecycle(
      store,
      undefined,
      cleanup,
      { reconcileMarketForCleanup: async () => { calls.push("reconcile"); } },
    );

    await lifecycle.lockAndCleanup("market-1");

    expect(calls[0]).to.equal("reconcile");
    expect(store.getMarket("market-1")?.state).to.equal("LOCKED");
  });
});

function order(pendingQuantity = 0n): StoredOrder {
  const now = Date.now();
  return {
    id: "order-1", signature: "signature", version: 1, network: "devnet", program_id: "program",
    market: "market-1", owner: "owner-1", side: "BUY", outcome_index: 0, price_bps: 5_000,
    quantity: "100", nonce: "1", order_pda: "pda-1", create_tx_signature: "create-1",
    original_quantity: 100n, remaining_quantity: 100n, pending_quantity: pendingQuantity,
    status: "OPEN", priority_at: now, created_at: now, updated_at: now,
  };
}
