import { expect } from "chai";
import type { Fill } from "../src/domain/settlement/types";
import { FillSettlementQueue } from "../src/clob/settlement";
import { ClobStore } from "../src/clob/store";
import type { StoredOrder } from "../src/clob/types";

describe("FillSettlementQueue recovery", () => {
  let store: ClobStore;

  beforeEach(() => {
    store = new ClobStore(":memory:");
    store.upsertMarket({
      market: "market-1",
      fixture_id: "1",
      market_type: "GoalInWindow",
      market_seq: "1",
      outcome_count: 2,
      expires_at: 2_000_000_000,
      state: "OPEN",
    });
    store.insertOrder(order("buy", "buyer", "BUY"));
    store.insertOrder(order("sell", "seller", "SELL"));
  });

  afterEach(() => store.close());

  it("resubmits retryable fills after periodic reconciliation", async () => {
    const candidate = fill();
    store.reserveFill(candidate, new Map([["buy", candidate.quantity], ["sell", candidate.quantity]]));
    store.markFillFailed(candidate.id, "known retryable failure");
    const submitted: string[] = [];
    const anchor = {
      getNextFillSequence: async () => 0n,
      settleClobFill: async (pending: Fill) => { submitted.push(pending.id); return "tx-signature"; },
      settleMintFill: async () => { throw new Error("unexpected mint fill"); },
    } as unknown as ConstructorParameters<typeof FillSettlementQueue>[1];
    const queue = new FillSettlementQueue(store, anchor);

    const result = await queue.reconcileAndRetry();

    expect(result.retry).to.deep.equal([candidate.id]);
    expect(submitted).to.deep.equal([candidate.id]);
    expect(store.getFill(candidate.id)?.status).to.equal("CONFIRMED");
    expect(store.getMarket("market-1")?.chain_fill_sequence).to.equal(1n);
  });

  it("confirms an ambiguous fill that landed before terminal cleanup", async () => {
    const candidate = fill();
    store.reserveFill(candidate, new Map([["buy", candidate.quantity], ["sell", candidate.quantity]]));
    store.markFillUnknown(candidate.id, "transport timeout");
    const queue = new FillSettlementQueue(store, {
      getNextFillSequence: async () => 1n,
    } as unknown as ConstructorParameters<typeof FillSettlementQueue>[1]);

    await queue.reconcileMarketForCleanup("market-1");

    expect(store.getFill(candidate.id)?.status).to.equal("CONFIRMED");
    expect(store.getOrder("buy")).to.include({ remaining_quantity: 900n, pending_quantity: 0n });
  });

  it("releases an ambiguous fill proven not to have landed before cleanup", async () => {
    const candidate = fill();
    store.reserveFill(candidate, new Map([["buy", candidate.quantity], ["sell", candidate.quantity]]));
    store.markFillUnknown(candidate.id, "transport timeout");
    const queue = new FillSettlementQueue(store, {
      getNextFillSequence: async () => 0n,
    } as unknown as ConstructorParameters<typeof FillSettlementQueue>[1]);

    await queue.reconcileMarketForCleanup("market-1");

    expect(store.getFill(candidate.id)?.status).to.equal("FAILED_FINAL");
    expect(store.getOrder("buy")?.pending_quantity).to.equal(0n);
    expect(store.getOrder("sell")?.pending_quantity).to.equal(0n);
  });

  it("submits MERGE orders in YES/NO outcome order", async () => {
    store.insertOrder(order("yes-sell", "yes-owner", "SELL", 0));
    store.insertOrder(order("no-sell", "no-owner", "SELL", 1));
    const candidate = mergeFill();
    store.reserveFill(candidate, new Map([["yes-sell", 100n], ["no-sell", 100n]]));
    let submittedOrders: StoredOrder[] = [];
    const queue = new FillSettlementQueue(store, {
      settleMergeFill: async (_fill: Fill, orders: StoredOrder[]) => { submittedOrders = orders; return "merge-signature"; },
    } as unknown as ConstructorParameters<typeof FillSettlementQueue>[1]);

    await queue.submit(candidate);

    expect(submittedOrders.map(candidateOrder => candidateOrder.id)).to.deep.equal(["yes-sell", "no-sell"]);
    expect(store.getFill(candidate.id)).to.include({ status: "CONFIRMED", tx_signature: "merge-signature" });
  });

  it("keeps MERGE reservations on ambiguous submission and does not resubmit at equal sequence", async () => {
    store.insertOrder(order("yes-sell", "yes-owner", "SELL", 0));
    store.insertOrder(order("no-sell", "no-owner", "SELL", 1));
    const candidate = mergeFill();
    store.reserveFill(candidate, new Map([["yes-sell", 100n], ["no-sell", 100n]]));
    let submissions = 0;
    const queue = new FillSettlementQueue(store, {
      settleMergeFill: async () => { submissions += 1; throw new Error("transport timeout"); },
      getNextFillSequence: async () => 0n,
    } as unknown as ConstructorParameters<typeof FillSettlementQueue>[1]);

    await expectRejected(queue.submit(candidate));
    const result = await queue.reconcileAndRetry();

    expect(submissions).to.equal(1);
    expect(result.retry).to.deep.equal([]);
    expect(store.getFill(candidate.id)?.status).to.equal("UNKNOWN");
    expect(store.getOrder("yes-sell")?.pending_quantity).to.equal(100n);
    expect(store.getOrder("no-sell")?.pending_quantity).to.equal(100n);
  });

  it("confirms a late MERGE after a retry reports a sequence conflict", async () => {
    store.insertOrder(order("yes-sell", "yes-owner", "SELL", 0));
    store.insertOrder(order("no-sell", "no-owner", "SELL", 1));
    const candidate = mergeFill();
    store.reserveFill(candidate, new Map([["yes-sell", 100n], ["no-sell", 100n]]));
    store.markFillFailed(candidate.id, "retry");
    const queue = new FillSettlementQueue(store, {
      settleMergeFill: async () => { throw new Error("InvalidFillSequence: Fill sequence is not the market's next sequence"); },
      getNextFillSequence: async () => 1n,
    } as unknown as ConstructorParameters<typeof FillSettlementQueue>[1]);

    await queue.submit(candidate);

    expect(store.getFill(candidate.id)?.status).to.equal("CONFIRMED");
    expect(store.getOrder("yes-sell")).to.include({ remaining_quantity: 900n, pending_quantity: 0n });
  });
});

function order(id: string, owner: string, side: StoredOrder["side"], outcome_index = 0): StoredOrder {
  const now = Date.now();
  return {
    id,
    signature: `signature-${id}`,
    version: 1,
    network: "devnet",
    program_id: "program",
    market: "market-1",
    owner,
    side,
    outcome_index,
    price_bps: 5_000,
    quantity: "1000",
    nonce: id,
    order_pda: `pda-${id}`,
    create_tx_signature: `create-${id}`,
    original_quantity: 1_000n,
    remaining_quantity: 1_000n,
    pending_quantity: 0n,
    status: "OPEN",
    priority_at: now,
    created_at: now,
    updated_at: now,
  };
}

function mergeFill(): Fill {
  const now = Date.now();
  return {
    id: "merge-fill", market: "market-1", market_sequence: 0n, kind: "MERGE",
    maker_order_ids: ["no-sell"], taker_order_ids: ["yes-sell"], prices_bps: [4_500, 5_000],
    quantity: 100n, status: "MATCHED", created_at: now, updated_at: now,
  };
}

async function expectRejected(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
    expect.fail("expected promise to reject");
  } catch {
    // Expected rejection.
  }
}

function fill(): Fill {
  const now = Date.now();
  return {
    id: "fill-0",
    market: "market-1",
    market_sequence: 0n,
    kind: "DIRECT",
    maker_order_ids: ["buy"],
    taker_order_ids: ["sell"],
    buyer: "buyer",
    seller: "seller",
    outcome_index: 0,
    prices_bps: [5_000],
    quantity: 100n,
    status: "MATCHED",
    created_at: now,
    updated_at: now,
  };
}
