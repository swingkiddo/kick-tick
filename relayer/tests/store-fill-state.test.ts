import { expect } from "chai";
import type { Fill } from "../src/domain/settlement/types";
import { MatchingEngine } from "../src/clob/matching-engine";
import { ClobStore } from "../src/clob/store";
import type { StoredOrder } from "../src/clob/types";

describe("ClobStore fill state invariants", () => {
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

  it("allows only one active fill per market and blocks behind UNKNOWN", () => {
    const first = fill("fill-0", 0n);
    store.reserveFill(first, quantities(first));

    expect(store.nextFillSequence("market-1")).to.equal(undefined);
    store.markFillUnknown(first.id, "transport timeout");
    expect(store.nextFillSequence("market-1")).to.equal(undefined);
    expect(() => store.reserveFill(fill("duplicate-0", 0n), quantities(first))).to.throw("unresolved fill");
  });

  it("releases known failures as terminal and safely reuses the expected chain sequence", () => {
    const first = fill("fill-0", 0n);
    store.reserveFill(first, quantities(first));
    store.releaseFill(first.id, "deterministic transaction failure");

    expect(store.getFill(first.id)?.status).to.equal("FAILED_FINAL");
    expect(store.getOrder("buy")?.pending_quantity).to.equal(0n);
    expect(store.getOrder("sell")?.pending_quantity).to.equal(0n);
    expect(store.nextFillSequence("market-1")).to.equal(0n);
  });

  it("confirms only the exact local chain sequence with an intact reservation", () => {
    const first = fill("fill-0", 0n);
    store.reserveFill(first, quantities(first));
    store.confirmFill(first.id);

    expect(store.getMarket("market-1")?.chain_fill_sequence).to.equal(1n);
    expect(store.getOrder("buy")).to.include({ remaining_quantity: 900n, pending_quantity: 0n });
    expect(() => store.reserveFill(fill("fill-2", 2n), quantities(first))).to.throw("stale; expected 1");
  });

  it("does not cancel an order with a pending fill reservation", () => {
    const first = fill("fill-0", 0n);
    store.reserveFill(first, quantities(first));

    expect(store.cancelOrder("buy", "buyer")).to.equal(false);
    expect(store.getOrder("buy")?.status).to.equal("OPEN");
    expect(store.getOrder("buy")?.pending_quantity).to.equal(100n);
  });

  it("sorts numeric fill sequences numerically", () => {
    insertRawFill(store, "fill-10", 10n);
    insertRawFill(store, "fill-2", 2n);

    expect(store.listPendingFills().map(candidate => candidate.market_sequence)).to.deep.equal([2n, 10n]);
  });

  it("reserves only one head fill and matches the next after confirmation", () => {
    store.insertOrder(order("buy-2", "buyer-2", "BUY"));
    store.insertOrder(order("sell-2", "seller-2", "SELL"));
    const engine = new MatchingEngine(store);
    const market = store.getMarket("market-1")!;

    const first = engine.match(market).fills;
    expect(first).to.have.length(1);
    expect(first[0].market_sequence).to.equal(0n);
    expect(store.listPendingFills()).to.have.length(1);

    store.confirmFill(first[0].id);
    const second = engine.match(store.getMarket("market-1")!).fills;
    expect(second).to.have.length(1);
    expect(second[0].market_sequence).to.equal(1n);
  });

  it("does not match behind an unresolved head fill", () => {
    const first = fill("fill-0", 0n);
    store.reserveFill(first, quantities(first));

    const result = new MatchingEngine(store).match(store.getMarket("market-1")!);

    expect(result.fills).to.deep.equal([]);
    expect(store.listPendingFills().map(candidate => candidate.id)).to.deep.equal([first.id]);
  });

  it("rolls back both reservations and the fill when the second order cannot be reserved", () => {
    const candidate = fill("rollback", 0n);
    const quantitiesToReserve = new Map<string, bigint>([["buy", 100n], ["missing-sell", 100n]]);

    expect(() => store.reserveFill(candidate, quantitiesToReserve)).to.throw("cannot reserve order missing-sell");

    expect(store.getOrder("buy")?.pending_quantity).to.equal(0n);
    expect(store.getOrder("sell")?.pending_quantity).to.equal(0n);
    expect(store.getFill(candidate.id)).to.equal(undefined);
  });

});

function order(id: string, owner: string, side: StoredOrder["side"]): StoredOrder {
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
    outcome_index: 0,
    price_bps: 5_000,
    quantity: "1000",
    nonce: id,
    expires_at: 2_000_000_000,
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

function fill(id: string, sequence: bigint): Fill {
  const now = Date.now();
  return {
    id,
    market: "market-1",
    market_sequence: sequence,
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

function quantities(candidate: Fill): ReadonlyMap<string, bigint> {
  return new Map([...candidate.maker_order_ids, ...candidate.taker_order_ids].map(id => [id, candidate.quantity]));
}

function insertRawFill(store: ClobStore, id: string, sequence: bigint): void {
  const now = Date.now();
  store.db.prepare(`INSERT INTO fills (
    id,market,market_sequence,kind,maker_order_ids,taker_order_ids,prices_bps,quantity,status,created_at,updated_at
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, "market-1", sequence, "DIRECT", "[]", "[]", "[5000]", "100", "MATCHED", now, now,
  );
}
