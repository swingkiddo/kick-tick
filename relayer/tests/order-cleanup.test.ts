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
      closeFilledOrder: async () => "unexpected",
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
      closeFilledOrder: async () => "unexpected",
      orderExists: async () => true,
    });
    first.enqueueMarket("market-1");
    await first.processPending("market-1").catch(() => undefined);

    expect(store.getOrder("order-1")?.status).to.equal("CLEANUP_PENDING");
    expect(store.listCleanupIntents(["FAILED"], "market-1")).to.have.length(1);

    const recovered = new OrderCleanupProcessor(store, {
      cleanupOrder: async () => { submissions += 1; return "must-not-submit"; },
      closeFilledOrder: async () => "unexpected",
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
      closeFilledOrder: async () => "unexpected",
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
      closeFilledOrder: async () => "unexpected",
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

  it("closes confirmed filled orders without changing their business status", async () => {
    store.insertOrder(order(0n, "FILLED", 0n));
    let existsChecks = 0;
    const calls: string[] = [];
    const cleanup = new OrderCleanupProcessor(store, {
      cleanupOrder: async () => "unexpected",
      closeFilledOrder: async () => { calls.push("close-filled"); return "filled-cleanup-signature"; },
      orderExists: async () => existsChecks++ === 0,
    });

    cleanup.enqueueFilled("market-1");
    expect(store.getOrder("order-1")?.status).to.equal("FILLED");
    await cleanup.processPending("market-1");

    expect(calls).to.deep.equal(["close-filled"]);
    expect(store.getOrder("order-1")?.status).to.equal("FILLED");
    expect(store.listCleanupIntents(["CONFIRMED"], "market-1")[0]).to.include({
      action_type: "FILLED",
      tx_signature: "filled-cleanup-signature",
    });
  });

  it("reconciles an ambiguous filled-order cleanup without submitting twice", async () => {
    store.insertOrder(order(0n, "FILLED", 0n));
    let submissions = 0;
    const first = new OrderCleanupProcessor(store, {
      cleanupOrder: async () => "unexpected",
      closeFilledOrder: async () => { submissions += 1; throw new Error("transport timeout"); },
      orderExists: async () => true,
    });
    first.enqueueFilled();
    await first.processPending().catch(() => undefined);

    const recovered = new OrderCleanupProcessor(store, {
      cleanupOrder: async () => "unexpected",
      closeFilledOrder: async () => { submissions += 1; return "must-not-submit"; },
      orderExists: async () => false,
    });
    recovered.enqueueFilled();
    await recovered.processPending();

    expect(submissions).to.equal(1);
    expect(store.getOrder("order-1")?.status).to.equal("FILLED");
    expect(store.listCleanupIntents(["CONFIRMED"])).to.have.length(1);
  });

  it("does not enqueue Open, Partial, or Cancelled orders as filled cleanup", () => {
    for (const status of ["OPEN", "PARTIAL", "CANCELLED"] as const) {
      const candidate = order(0n, status, status === "PARTIAL" ? 50n : 100n);
      candidate.id = `order-${status}`;
      candidate.nonce = status;
      candidate.order_pda = `pda-${status}`;
      store.insertOrder(candidate);
    }
    const cleanup = new OrderCleanupProcessor(store, {
      cleanupOrder: async () => "unexpected",
      closeFilledOrder: async () => "unexpected",
      orderExists: async () => true,
    });

    expect(cleanup.enqueueFilled()).to.deep.equal([]);
  });
});

function order(
  pendingQuantity = 0n,
  status: StoredOrder["status"] = "OPEN",
  remainingQuantity = 100n,
): StoredOrder {
  const now = Date.now();
  return {
    id: "order-1", signature: "signature", version: 1, network: "devnet", program_id: "program",
    market: "market-1", owner: "owner-1", side: "BUY", outcome_index: 0, price_bps: 5_000,
    quantity: "100", nonce: "1", order_pda: "pda-1", create_tx_signature: "create-1",
    original_quantity: 100n, remaining_quantity: remainingQuantity, pending_quantity: pendingQuantity,
    status, priority_at: now, created_at: now, updated_at: now,
  };
}
