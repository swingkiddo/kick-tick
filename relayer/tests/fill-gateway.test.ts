import { expect } from "chai";
import { PublicKey } from "@solana/web3.js";
import { FillGateway } from "../src/infrastructure/solana/fill-gateway";
import type { Fill } from "../src/domain/settlement/types";
import type { StoredOrder } from "../src/clob/types";

describe("FillGateway MERGE accounts", () => {
  it("maps outcome 0 to yes and outcome 1 to no regardless of maker/taker", async () => {
    const market = PublicKey.unique();
    const yesOwner = PublicKey.unique();
    const noOwner = PublicKey.unique();
    const yesOrderPda = PublicKey.unique();
    const noOrderPda = PublicKey.unique();
    let accounts: any;
    let args: any[] = [];
    const builder = {
      accountsStrict(value: any) { accounts = value; return this; },
      transaction: async () => "transaction",
    };
    const context = {
      walletPublicKey: PublicKey.unique(),
      config: { collateralMint: PublicKey.unique() },
      program: { methods: { settleMerge: (...value: any[]) => { args = value; return builder; } } },
      send: async () => "merge-signature",
    };
    const pdas = {
      config: () => [PublicKey.unique(), 1],
      marketVault: () => [PublicKey.unique(), 1],
      userAccount: (owner: PublicKey) => [owner, 1],
      userVault: (owner: PublicKey) => [owner, 1],
      position: (_market: PublicKey, owner: PublicKey) => [owner, 1],
    };
    const gateway = new FillGateway(context as any, pdas as any);
    const fill = mergeFill(market.toBase58(), "no", "yes");

    const signature = await gateway.settleMergeFill(fill, [
      order("yes", yesOwner, yesOrderPda, 0),
      order("no", noOwner, noOrderPda, 1),
    ]);

    expect(signature).to.equal("merge-signature");
    expect(args[0].toString()).to.equal("7");
    expect(args[1].toString()).to.equal("100");
    expect(accounts.yes.owner.equals(yesOwner)).to.equal(true);
    expect(accounts.yes.order.equals(yesOrderPda)).to.equal(true);
    expect(accounts.no.owner.equals(noOwner)).to.equal(true);
    expect(accounts.no.order.equals(noOrderPda)).to.equal(true);
  });
});

function mergeFill(market: string, maker: string, taker: string): Fill {
  return {
    id: "merge", market, market_sequence: 7n, kind: "MERGE",
    maker_order_ids: [maker], taker_order_ids: [taker], prices_bps: [4_500, 5_000],
    quantity: 100n, status: "MATCHED", created_at: 1, updated_at: 1,
  };
}

function order(id: string, owner: PublicKey, orderPda: PublicKey, outcome_index: number): StoredOrder {
  return {
    id, owner: owner.toBase58(), side: "SELL", outcome_index, price_bps: outcome_index ? 5_000 : 4_500,
    signature: id, version: 1, network: "devnet", program_id: PublicKey.unique().toBase58(),
    market: PublicKey.unique().toBase58(), quantity: "100", nonce: id, order_pda: orderPda.toBase58(),
    create_tx_signature: id, original_quantity: 100n, remaining_quantity: 100n, pending_quantity: 0n,
    status: "OPEN", priority_at: outcome_index, created_at: 1, updated_at: 1,
  };
}
