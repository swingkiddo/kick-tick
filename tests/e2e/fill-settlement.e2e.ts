import { assert } from "chai";
import { PublicKey } from "@solana/web3.js";
import { ClobStore } from "../../relayer/src/clob/store";
import { MarketType } from "../../relayer/src/domain/markets";
import { TestWsClient } from "../relayer/ws-client";
import { deterministicKeypair } from "../shared/wallets";
import { authenticate, createOrder, E2E_ORDER_QUANTITY as QUANTITY, fundAndDeposit, signedOrder } from "../shared/trading";
import { waitFor } from "../shared/wait";
import { findPositionPda } from "../solana/anchor-environment";
import { E2eSession } from "./setup";

const FIXTURE_ID = 1_000_002;

describe("E2E fill settlement", function () {
  this.timeout(1_000_000);
  const session = new E2eSession();

  after(async () => session.stop());

  it("settles complementary signed BUY orders once on-chain", async () => {
    const relayer = await session.start("fill-settlement.json");
    const context = session.context!;
    const store = new ClobStore(relayer.databasePath);
    const buyerYes = deterministicKeypair("buyer-1");
    const buyerNo = deterministicKeypair("buyer-2");
    const clientYes = new TestWsClient();
    const clientNo = new TestWsClient();
    try {
      await session.txline.waitForSseClient();
      session.txline.publish({ id: "penalty-1", data: { FixtureId: FIXTURE_ID, Id: 21, Seq: 201, Ts: 1_700_000_021, Action: "penalty", GameState: "FirstHalf", Participant1IsHome: true } });
      await waitFor(() => store.listMarkets().some(m => m.fixture_id === String(FIXTURE_ID) && m.market_type === MarketType.PenaltyShot), { description: "open PenaltyShot market" });
      const market = store.listMarkets().find(m => m.fixture_id === String(FIXTURE_ID) && m.market_type === MarketType.PenaltyShot)!;

      await fundAndDeposit(context, buyerYes, 20_000n);
      await fundAndDeposit(context, buyerNo, 20_000n);
      const yesOrder = await createOrder(context, buyerYes, new PublicKey(market.market), 1n, 0, 5_000);
      const noOrder = await createOrder(context, buyerNo, new PublicKey(market.market), 2n, 1, 5_000);

      await clientYes.connect(relayer.wsUrl);
      await clientNo.connect(relayer.wsUrl);
      await clientYes.next("welcome");
      await clientNo.next("welcome");
      await authenticate(clientYes, buyerYes);
      await authenticate(clientNo, buyerNo);
      clientYes.send({ type: "submit_order", data: signedOrder(context, buyerYes, market.market, yesOrder, 1n, 0, 5_000) });
      assert.equal((await clientYes.next("order_ack")).type, "order_ack");
      clientNo.send({ type: "submit_order", data: signedOrder(context, buyerNo, market.market, noOrder, 2n, 1, 5_000) });
      assert.equal((await clientNo.next("order_ack")).type, "order_ack");

      await waitFor(() => confirmedFill(store, market.market) !== undefined, { timeoutMs: 30_000, description: "confirmed MINT fill" });
      const fill = confirmedFill(store, market.market)!;
      assert.equal(fill.kind, "MINT");
      assert.equal(fill.market_sequence, 0n);
      assert.equal(fill.quantity, QUANTITY);
      assert.equal(store.getMarket(market.market)?.chain_fill_sequence, 1n);
      assert.equal((await context.program.account.market.fetch(new PublicKey(market.market))).fillSequence.toString(), "1");
      const yesPosition = await context.program.account.position.fetch(findPositionPda(new PublicKey(market.market), buyerYes.publicKey, context.programId));
      const noPosition = await context.program.account.position.fetch(findPositionPda(new PublicKey(market.market), buyerNo.publicKey, context.programId));
      assert.equal(yesPosition.shares[0].toString(), QUANTITY.toString());
      assert.equal(noPosition.shares[1].toString(), QUANTITY.toString());
      await waitFor(async () =>
        (await context.provider.connection.getAccountInfo(yesOrder.pda)) === null
        && (await context.provider.connection.getAccountInfo(noOrder.pda)) === null,
      { timeoutMs: 30_000, description: "permissionless cleanup of filled Order PDAs" });
    } finally {
      clientYes.close(); clientNo.close(); store.close();
    }
  });
});

function confirmedFill(store: ClobStore, market: string) {
  const row = store.db.prepare("SELECT id FROM fills WHERE market=? AND status='CONFIRMED' ORDER BY created_at LIMIT 1").get(market) as { id?: string } | undefined;
  return row?.id ? store.getFill(row.id) : undefined;
}
