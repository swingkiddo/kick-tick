import { expect } from "chai";
import { PublicKey } from "@solana/web3.js";
import { ClobRecovery } from "../src/clob/recovery";
import { MatchingEngine } from "../src/clob/matching-engine";
import { ClobStore } from "../src/clob/store";
import type { StoredOrder } from "../src/clob/types";
import { assertConfigAccountLayout, decodePositionAccount } from "../src/infrastructure/solana/account-reader";
import { ConfigLayoutVersionError, PositionLayoutVersionError } from "../src/infrastructure/solana/errors";

const POSITION_DISCRIMINATOR = Buffer.from([170, 188, 143, 228, 122, 64, 247, 208]);

describe("Position layout and active-order reconciliation", () => {
  it("accepts only the fresh 242-byte Config layout", () => {
    expect(() => assertConfigAccountLayout(Buffer.alloc(242))).not.to.throw();
    expect(() => assertConfigAccountLayout(Buffer.alloc(250))).to.throw(
      ConfigLayoutVersionError,
      "expected 242 bytes without finality_delay",
    );
  });

  it("decodes the 126-byte Position layout including active_orders", () => {
    const owner = PublicKey.unique();
    const market = PublicKey.unique();
    const data = Buffer.alloc(126);
    POSITION_DISCRIMINATOR.copy(data, 0);
    owner.toBuffer().copy(data, 8);
    market.toBuffer().copy(data, 40);
    data.writeBigUInt64LE(11n, 72);
    data.writeBigUInt64LE(7n, 104);
    data.writeUInt32LE(3, 120);
    data[124] = 1;
    data[125] = 254;

    const position = decodePositionAccount(data);

    expect(position.owner.equals(owner)).to.equal(true);
    expect(position.market.equals(market)).to.equal(true);
    expect(position.shares).to.deep.equal([11n, 0n, 0n]);
    expect(position.lockedShares).to.deep.equal([0n, 7n, 0n]);
    expect(position.activeOrders).to.equal(3);
    expect(position.claimed).to.equal(true);
    expect(position.bump).to.equal(254);
  });

  it("rejects stale Position bytes with an explicit layout version error", () => {
    expect(() => decodePositionAccount(Buffer.alloc(122))).to.throw(PositionLayoutVersionError, "expected version with 126 bytes");
  });

  it("reports local and on-chain active-order count mismatches", async () => {
    const store = new ClobStore(":memory:");
    try {
      store.upsertMarket({
        market: "market-1",
        fixture_id: "1",
        market_type: "GoalInWindow",
        market_seq: "1",
        outcome_count: 2,
        expires_at: 2_000_000_000,
        state: "OPEN",
      });
      store.insertOrder(order("one"));
      const recovery = new ClobRecovery(store, new MatchingEngine(store));

      const result = await recovery.recover({
        getNextFillSequence: async () => 0n,
        getPositionActiveOrders: async () => 2,
      });

      expect(result.active_order_mismatches).to.deep.equal([{
        market: "market-1",
        owner: "owner-1",
        local: 1,
        onChain: 2,
      }]);
    } finally {
      store.close();
    }
  });
});

function order(id: string): StoredOrder {
  const now = Date.now();
  return {
    id,
    signature: `signature-${id}`,
    version: 1,
    network: "devnet",
    program_id: "program",
    market: "market-1",
    owner: "owner-1",
    side: "BUY",
    outcome_index: 0,
    price_bps: 5_000,
    quantity: "100",
    nonce: id,
    order_pda: `pda-${id}`,
    create_tx_signature: `create-${id}`,
    original_quantity: 100n,
    remaining_quantity: 100n,
    pending_quantity: 0n,
    status: "OPEN",
    priority_at: now,
    created_at: now,
    updated_at: now,
  };
}
