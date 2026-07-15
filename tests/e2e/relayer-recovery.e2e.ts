import { assert } from "chai";
import { PublicKey } from "@solana/web3.js";
import { ClobStore } from "../../relayer/src/clob/store";
import { MarketType } from "../../relayer/src/domain/markets";
import { TestWsClient } from "../relayer/ws-client";
import { authenticate, createOrder, fundAndDeposit, signedOrder } from "../shared/trading";
import { deterministicKeypair } from "../shared/wallets";
import { waitFor } from "../shared/wait";
import { E2eSession } from "./setup";

const FIXTURE_ID = 1_000_003;

describe("E2E relayer recovery", function () {
  this.timeout(1_000_000);
  const session = new E2eSession();

  after(async () => session.stop());

  it("restores resting/private orders and confirmed fills without replaying settlement", async () => {
    const relayer = await session.start("relayer-recovery.json");
    const context = session.context!;
    const store = new ClobStore(relayer.databasePath);
    const restingOwner = deterministicKeypair("recovery-resting");
    const fillYesOwner = deterministicKeypair("recovery-fill-yes");
    const fillNoOwner = deterministicKeypair("recovery-fill-no");
    const restingClient = new TestWsClient();
    const fillYesClient = new TestWsClient();
    const fillNoClient = new TestWsClient();
    try {
      await session.txline.waitForSseClient();
      session.txline.publish({ id: "penalty-3", data: { FixtureId: FIXTURE_ID, Id: 31, Seq: 301, Ts: 1_700_000_031, Action: "penalty", GameState: "FirstHalf", Participant1IsHome: true } });
      await waitFor(() => store.listMarkets().some(m => m.fixture_id === String(FIXTURE_ID) && m.market_type === MarketType.PenaltyShot), { description: "durable market before restart" });
      const marketsBefore = store.listMarkets().filter(m => m.fixture_id === String(FIXTURE_ID));
      assert.lengthOf(marketsBefore, 1);
      assert.equal(store.getFixtureCursor(String(FIXTURE_ID))?.last_seq, 301);

      await fundAndDeposit(context, restingOwner, 20_000n);
      await fundAndDeposit(context, fillYesOwner, 20_000n);
      await fundAndDeposit(context, fillNoOwner, 20_000n);
      const market = new PublicKey(marketsBefore[0].market);
      const yesOrder = await createOrder(context, fillYesOwner, market, 32n, 0, 5_000);
      const noOrder = await createOrder(context, fillNoOwner, market, 33n, 1, 5_000);
      await Promise.all([restingClient.connect(relayer.wsUrl), fillYesClient.connect(relayer.wsUrl), fillNoClient.connect(relayer.wsUrl)]);
      await Promise.all([restingClient.next("welcome"), fillYesClient.next("welcome"), fillNoClient.next("welcome")]);
      await Promise.all([authenticate(restingClient, restingOwner), authenticate(fillYesClient, fillYesOwner), authenticate(fillNoClient, fillNoOwner)]);
      await Promise.all([restingClient.next("private_orders"), fillYesClient.next("private_orders"), fillNoClient.next("private_orders")]);
      fillYesClient.send({ type: "submit_order", data: signedOrder(context, fillYesOwner, market.toBase58(), yesOrder, 32n, 0, 5_000) });
      assert.equal((await fillYesClient.next("order_ack")).type, "order_ack");
      fillNoClient.send({ type: "submit_order", data: signedOrder(context, fillNoOwner, market.toBase58(), noOrder, 33n, 1, 5_000) });
      assert.equal((await fillNoClient.next("order_ack")).type, "order_ack");
      // Crash after durable matching/submission but before the assertion sees a
      // confirmation. Recovery must reconcile or safely retry this exact head
      // fill, never allocate a duplicate sequence.
      await relayer.restart({ preserveDatabase: true });
      await session.txline.waitForSseClient();
      await restingClient.connect(relayer.wsUrl);
      await restingClient.next("welcome");
      await authenticate(restingClient, restingOwner);
      await restingClient.next("private_orders");
      try {
        await waitFor(() => confirmedFillCount(store, marketsBefore[0].market) === 1, { timeoutMs: 30_000, description: "confirmed fill before restart" });
      } catch (error) {
        const orders = store.listOpenOrders(marketsBefore[0].market).map(order => ({ owner: order.owner, outcome: order.outcome_index, price: order.price_bps, remaining: order.remaining_quantity.toString(), pending: order.pending_quantity.toString() }));
        const fills = store.db.prepare("SELECT kind,status,error FROM fills WHERE market=?").all(marketsBefore[0].market);
        throw new Error(`${error instanceof Error ? error.message : error}\norders=${JSON.stringify(orders)}\nfills=${JSON.stringify(fills)}\nrelayer=${relayer.logs}`);
      }
      const restingOrder = await createOrder(context, restingOwner, market, 31n, 0, 4_000);
      restingClient.send({ type: "submit_order", data: signedOrder(context, restingOwner, market.toBase58(), restingOrder, 31n, 0, 4_000) });
      assert.equal((await restingClient.next("order_ack")).type, "order_ack");
      const fillSequence = store.getMarket(marketsBefore[0].market)?.chain_fill_sequence;
      assert.equal(fillSequence, 1n);
      assert.equal((await context.program.account.market.fetch(market)).fillSequence.toString(), "1");
      assert.lengthOf(store.listOpenOrders(marketsBefore[0].market), 1, "resting order remains open");
      restingClient.close(); fillYesClient.close(); fillNoClient.close();

      await relayer.restart({ preserveDatabase: true });
      await session.txline.waitForSseClient();
      await waitFor(() => store.listMarkets().filter(m => m.fixture_id === String(FIXTURE_ID)).length === 1, { description: "single restored market" });
      assert.equal(store.getFixtureCursor(String(FIXTURE_ID))?.last_seq, 301);
      assert.equal(store.getMarket(marketsBefore[0].market)?.chain_fill_sequence, fillSequence, "recovery does not resubmit confirmed fill");
      assert.equal(confirmedFillCount(store, marketsBefore[0].market), 1);
      assert.equal((await context.program.account.market.fetch(market)).fillSequence.toString(), "1", "restart does not change on-chain fill sequence");

      const client = new TestWsClient();
      try {
        await client.connect(relayer.wsUrl);
        await client.next("welcome");
        await authenticate(client, restingOwner);
        const privateOrders = await client.next("private_orders");
        const restoredOrders = privateOrders.data as Array<{ order_pda: string; status: string; remaining_quantity: string }>;
        assert.isTrue(
          restoredOrders.some(order => order.order_pda === restingOrder.pda.toBase58() && order.status === "OPEN" && order.remaining_quantity === "1000"),
          `resting order was not restored: ${JSON.stringify(restoredOrders)}`,
        );
        client.send({ type: "subscribe_market", data: { market: marketsBefore[0].market } });
        const restored = await client.next("market_update");
        assert.deepInclude(restored.data as object, { market: marketsBefore[0].market, state: "OPEN" });
      } finally { client.close(); }

      session.txline.publish({ id: "penalty-3-replay", data: { FixtureId: FIXTURE_ID, Id: 31, Seq: 301, Ts: 1_700_000_031, Action: "penalty", GameState: "FirstHalf", Participant1IsHome: true } });
      await new Promise(resolve => setTimeout(resolve, 500));
      assert.lengthOf(store.listMarkets().filter(m => m.fixture_id === String(FIXTURE_ID)), 1);
      assert.equal(store.getFixtureCursor(String(FIXTURE_ID))?.last_seq, 301);
      assert.equal(store.getMarket(marketsBefore[0].market)?.chain_fill_sequence, fillSequence);
      assert.equal(confirmedFillCount(store, marketsBefore[0].market), 1, "replayed TxLINE update does not repeat settlement");
      assert.equal((await context.program.account.market.fetch(market)).fillSequence.toString(), "1");
    } finally { restingClient.close(); fillYesClient.close(); fillNoClient.close(); store.close(); }
  });
});

function confirmedFillCount(store: ClobStore, market: string): number {
  const row = store.db.prepare("SELECT COUNT(*) AS count FROM fills WHERE market=? AND status='CONFIRMED'").get(market) as { count: number | bigint };
  return Number(row.count);
}
