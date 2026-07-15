import { expect } from "chai";
import { MatchingEngine } from "../src/clob/matching-engine";
import { ClobStore } from "../src/clob/store";
import type { StoredOrder } from "../src/clob/types";

describe("MatchingEngine binary settlement paths", () => {
  let store: ClobStore;

  beforeEach(() => {
    store = new ClobStore(":memory:");
    market(store, "binary", 2);
  });

  afterEach(() => store.close());

  it("matches DIRECT first with best-price then time priority", () => {
    add(store, order("older-buy", "buyer-a", "BUY", 0, 5_500, 200n, 1));
    add(store, order("best-buy", "buyer-b", "BUY", 0, 6_000, 200n, 2));
    add(store, order("best-sell", "seller-a", "SELL", 0, 5_000, 150n, 3));
    add(store, order("mint-no", "buyer-c", "BUY", 1, 4_500, 200n, 4));
    add(store, order("merge-yes", "seller-b", "SELL", 0, 4_000, 200n, 5));
    add(store, order("merge-no", "seller-c", "SELL", 1, 5_000, 200n, 6));

    const fill = match(store);

    expect(fill).to.include({ kind: "DIRECT", buyer: "buyer-b", seller: "seller-b", outcome_index: 0, quantity: 200n });
    expect(fill.maker_order_ids).to.deep.equal(["best-buy"]);
    expect(fill.taker_order_ids).to.deep.equal(["merge-yes"]);
    expect(fill.prices_bps).to.deep.equal([6_000]);
  });

  it("matches complementary BUY orders as MINT with maker residual pricing", () => {
    add(store, order("no-maker", "no-owner", "BUY", 1, 4_700, 300n, 1));
    add(store, order("yes-taker", "yes-owner", "BUY", 0, 5_500, 125n, 2));

    const fill = match(store);

    expect(fill).to.include({ kind: "MINT", quantity: 125n });
    expect(fill.maker_order_ids).to.deep.equal(["no-maker"]);
    expect(fill.taker_order_ids).to.deep.equal(["yes-taker"]);
    expect(fill.prices_bps).to.deep.equal([5_300, 4_700]);
  });

  it("matches complementary SELL orders as MERGE and stores [YES, NO] limits", () => {
    add(store, order("no-taker", "no-owner", "SELL", 1, 5_100, 180n, 2));
    add(store, order("yes-maker", "yes-owner", "SELL", 0, 4_700, 250n, 1));

    const fill = match(store);

    expect(fill).to.include({ kind: "MERGE", quantity: 180n });
    expect(fill.maker_order_ids).to.deep.equal(["yes-maker"]);
    expect(fill.taker_order_ids).to.deep.equal(["no-taker"]);
    expect(fill.prices_bps).to.deep.equal([4_700, 5_100]);
    expect(store.getOrder("yes-maker")?.pending_quantity).to.equal(180n);
    expect(store.getOrder("no-taker")?.pending_quantity).to.equal(180n);
  });

  it("uses price-time priority within MINT and MERGE books", () => {
    add(store, order("yes-late", "yes-late-owner", "BUY", 0, 5_500, 100n, 3));
    add(store, order("yes-best-old", "yes-old-owner", "BUY", 0, 5_500, 100n, 1));
    add(store, order("yes-worse", "yes-worse-owner", "BUY", 0, 5_400, 100n, 0));
    add(store, order("no", "no-owner", "BUY", 1, 4_600, 100n, 4));

    const fill = match(store);

    expect([...fill.maker_order_ids, ...fill.taker_order_ids]).to.include("yes-best-old");
    expect([...fill.maker_order_ids, ...fill.taker_order_ids]).not.to.include("yes-late");
    expect([...fill.maker_order_ids, ...fill.taker_order_ids]).not.to.include("yes-worse");
  });

  it("reserves only the matched slice of a partial DIRECT order and leaves its residual tradable after confirmation", () => {
    add(store, order("buy", "buyer", "BUY", 0, 5_000, 100n, 1));
    add(store, order("sell", "seller", "SELL", 0, 4_900, 250n, 2));

    const fill = match(store);
    expect(fill).to.include({ kind: "DIRECT", quantity: 100n });
    expect(store.getOrder("sell")).to.include({ remaining_quantity: 250n, pending_quantity: 100n, status: "OPEN" });
    store.confirmFill(fill.id);
    expect(store.getOrder("sell")).to.include({ remaining_quantity: 150n, pending_quantity: 0n, status: "PARTIAL" });
    expect(store.listPendingFills("binary")).to.deep.equal([]);
  });

  it("does not reserve invalid or non-crossing pairs", () => {
    const cases: StoredOrder[][] = [
      [order("same-side-a", "a", "BUY", 0, 6_000), order("same-side-b", "b", "BUY", 0, 6_000)],
      [order("opposite-a", "a", "BUY", 0, 6_000), order("opposite-b", "b", "SELL", 1, 4_000)],
      [order("owner-a", "same", "BUY", 0, 6_000), order("owner-b", "same", "BUY", 1, 4_000)],
      [order("mint-a", "a", "BUY", 0, 5_000), order("mint-b", "b", "BUY", 1, 4_900)],
      [order("merge-a", "a", "SELL", 0, 5_100), order("merge-b", "b", "SELL", 1, 5_000)],
      [order("tiny-a", "a", "SELL", 0, 4_000, 99n), order("tiny-b", "b", "SELL", 1, 5_000, 99n)],
    ];

    for (const [index, orders] of cases.entries()) {
      if (index > 0) {
        store.close();
        store = new ClobStore(":memory:");
        market(store, "binary", 2);
      }
      orders.forEach(candidate => add(store, candidate));
      expect(new MatchingEngine(store).match(store.getMarket("binary")!).fills, `case ${index}`).to.deep.equal([]);
      orders.forEach(candidate => expect(store.getOrder(candidate.id)?.pending_quantity).to.equal(0n));
      expect(store.listPendingFills()).to.deep.equal([]);
    }
  });

  it("never matches a ternary market", () => {
    market(store, "ternary", 3);
    add(store, order("ternary-buy", "a", "BUY", 0, 6_000, 100n, 1, "ternary"));
    add(store, order("ternary-sell", "b", "SELL", 0, 5_000, 100n, 2, "ternary"));

    expect(new MatchingEngine(store).match(store.getMarket("ternary")!).fills).to.deep.equal([]);
    expect(store.getOrder("ternary-buy")?.pending_quantity).to.equal(0n);
  });
});

function market(store: ClobStore, address: string, outcome_count: number): void {
  store.upsertMarket({
    market: address, fixture_id: "1", market_type: "GoalInWindow", market_seq: "1",
    outcome_count, expires_at: 2_000_000_000, state: "OPEN",
  });
}

function add(store: ClobStore, candidate: StoredOrder): void { store.insertOrder(candidate); }

function match(store: ClobStore) {
  const fills = new MatchingEngine(store).match(store.getMarket("binary")!).fills;
  expect(fills).to.have.length(1);
  return fills[0];
}

function order(
  id: string,
  owner: string,
  side: StoredOrder["side"],
  outcome_index: number,
  price_bps: number,
  quantity = 100n,
  priority_at = 1,
  marketAddress = "binary",
): StoredOrder {
  return {
    id, owner, side, outcome_index, price_bps, priority_at, market: marketAddress,
    signature: `signature-${id}`, version: 1, network: "devnet", program_id: "program",
    quantity: quantity.toString(), nonce: id, expires_at: 2_000_000_000,
    order_pda: `pda-${id}`, create_tx_signature: `create-${id}`,
    original_quantity: quantity, remaining_quantity: quantity, pending_quantity: 0n,
    status: "OPEN", created_at: priority_at, updated_at: priority_at,
  };
}
