import { assert } from "chai";
import { PublicKey } from "@solana/web3.js";
import { ClobStore } from "../../relayer/src/clob/store";
import { MarketType } from "../../relayer/src/domain/markets";
import { TestWsClient } from "../relayer/ws-client";
import { authenticate, cancelOrder, createOrder, fundAndDeposit, signedCancellation, signedOrder, split } from "../shared/trading";
import { deterministicKeypair } from "../shared/wallets";
import { waitFor } from "../shared/wait";
import { findOrderPda } from "../solana/anchor-environment";
import { E2eSession } from "./setup";

const FIXTURE_ID = 1_000_002;

describe("E2E trading order lifecycle and admission rejection", function () {
  this.timeout(1_000_000);

  it("persists create/cancel exactly once and rejects duplicate, invalid, foreign, same-owner, and non-crossing submissions", async () => {
    const session = new E2eSession();
    let store: ClobStore | undefined;
    const clients: TestWsClient[] = [];
    try {
      const relayer = await session.start("fill-settlement.json");
      store = new ClobStore(relayer.databasePath);
      await session.txline.waitForSseClient();
      const market = await openPenaltyMarket(session, store, 51, 501);
      const owner = deterministicKeypair("lifecycle-owner");
      const intruder = deterministicKeypair("lifecycle-intruder");
      await Promise.all([fundAndDeposit(session.context, owner, 20_000n), fundAndDeposit(session.context, intruder, 20_000n)]);

      const ownerClient = await authed(relayer.wsUrl, owner, clients);
      const intruderClient = await authed(relayer.wsUrl, intruder, clients);
      const buy = await createOrder(session.context, owner, market, 511n, 0, 5_000, "BUY");
      const signed = signedOrder(session.context, owner, market.toBase58(), buy, 511n, 0, 5_000, "BUY");
      ownerClient.send({ type: "submit_order", data: signed });
      const acknowledgement = await ownerClient.next("order_ack");
      const orderId = (acknowledgement.data as { order_id: string }).order_id;
      assert.equal(store.getOrder(orderId)?.status, "OPEN");

      ownerClient.send({ type: "submit_order", data: signed });
      assert.match(JSON.stringify((await ownerClient.next("order_rejected")).data), /UNIQUE|nonce|order/i, "duplicate submit/PDA is durable and rejected");

      const invalid = await createOrder(session.context, owner, market, 512n, 1, 5_000, "BUY");
      const invalidSigned = signedOrder(session.context, owner, market.toBase58(), invalid, 512n, 1, 5_000, "BUY");
      invalidSigned.signature = Buffer.alloc(64).toString("base64");
      ownerClient.send({ type: "submit_order", data: invalidSigned });
      assert.match(JSON.stringify((await ownerClient.next("order_rejected")).data), /signature/i, "invalid signed payload is rejected before insertion");

      intruderClient.send({ type: "cancel_order", data: signedCancellation(session.context, owner, orderId, buy.pda, 511n, "not-a-transaction") });
      assert.match(JSON.stringify((await intruderClient.next("error")).data), /CANCEL_REJECTED|authenticated wallet/i, "another wallet cannot cancel an order");

      const cancelSignature = await cancelOrder(session.context, owner, market, buy.pda);
      ownerClient.send({ type: "cancel_order", data: signedCancellation(session.context, owner, orderId, buy.pda, 511n, cancelSignature) });
      assert.equal((await ownerClient.next("order_cancelled")).type, "order_cancelled");
      assert.equal(store.getOrder(orderId)?.status, "CANCELLED");
      assert.isNull(await session.context.provider.connection.getAccountInfo(buy.pda), "confirmed cancellation closes the Order PDA");

      await split(session.context, owner, market, 1_000n);
      const ownBuy = await createOrder(session.context, owner, market, 513n, 0, 5_000, "BUY");
      const ownSell = await createOrder(session.context, owner, market, 514n, 0, 4_900, "SELL");
      ownerClient.send({ type: "submit_order", data: signedOrder(session.context, owner, market.toBase58(), ownBuy, 513n, 0, 5_000, "BUY") });
      await ownerClient.next("order_ack");
      ownerClient.send({ type: "submit_order", data: signedOrder(session.context, owner, market.toBase58(), ownSell, 514n, 0, 4_900, "SELL") });
      await ownerClient.next("order_ack");
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(fillCount(store, market), 0, "same-owner orders never self-cross");

      const other = deterministicKeypair("lifecycle-other");
      await fundAndDeposit(session.context, other, 20_000n);
      const otherClient = await authed(relayer.wsUrl, other, clients);
      const nonCrossing = await createOrder(session.context, other, market, 515n, 0, 4_800, "BUY");
      otherClient.send({ type: "submit_order", data: signedOrder(session.context, other, market.toBase58(), nonCrossing, 515n, 0, 4_800, "BUY") });
      await otherClient.next("order_ack");
      assert.equal(fillCount(store, market), 0, "non-crossing prices remain resting orders");

      const poor = deterministicKeypair("lifecycle-poor");
      await fundAndDeposit(session.context, poor, 100n);
      await expectRejected(createOrder(session.context, poor, market, 516n, 0, 9_900, "BUY", 1_000n), /InsufficientBalance|insufficient/i);
      await expectRejected(createOrder(session.context, poor, market, 517n, 0, 5_000, "SELL"), /InsufficientShares|insufficient/i);
    } finally {
      clients.forEach(client => client.close());
      store?.close();
      await session.stop();
    }
  });

  it("rejects ternary markets consistently at contract, WebSocket admission, and matching boundaries", async () => {
    const session = new E2eSession();
    let store: ClobStore | undefined;
    const clients: TestWsClient[] = [];
    try {
      const relayer = await session.start("fill-settlement.json");
      store = new ClobStore(relayer.databasePath);
      await session.txline.waitForSseClient();
      // The first live event creates the fixture/match. The dev control plane
      // then opens an actual on-chain ternary market through the same runtime.
      await openPenaltyMarket(session, store, 52, 502);
      const control = new TestWsClient();
      clients.push(control);
      await control.connect(relayer.wsUrl);
      await control.next("welcome");
      control.send({ type: "test_create_market", data: { fixtureId: FIXTURE_ID, marketType: MarketType.NextGoalSide, marketSeq: 77, deadlineSeconds: 60 } });
      await control.nextMatching("test_ack", message => (message.data as { command?: string } | undefined)?.command === "test_create_market");
      await waitFor(() => store!.listMarkets().some(row => row.fixture_id === String(FIXTURE_ID) && row.market_type === MarketType.NextGoalSide), { description: "persisted ternary market" });
      const ternary = store.listMarkets().find(row => row.fixture_id === String(FIXTURE_ID) && row.market_type === MarketType.NextGoalSide)!;
      assert.equal(ternary.outcome_count, 3);
      const owner = deterministicKeypair("ternary-owner");
      await fundAndDeposit(session.context, owner, 20_000n);
      const market = new PublicKey(ternary.market);
      await expectRejected(createOrder(session.context, owner, market, 771n, 0, 5_000, "BUY"), /BinaryMarketOnly|binary/i);

      const client = await authed(relayer.wsUrl, owner, clients);
      const pda = findOrderPda(owner.publicKey, 772n, session.context.programId);
      client.send({ type: "submit_order", data: signedOrder(session.context, owner, market.toBase58(), { pda, signature: "synthetic-not-queried" }, 772n, 0, 5_000, "BUY") });
      assert.match(JSON.stringify((await client.next("order_rejected")).data), /binary/i);
      assert.equal(fillCount(store, market), 0, "the matcher never reserves a fill on a ternary market");
    } finally {
      clients.forEach(client => client.close());
      store?.close();
      await session.stop();
    }
  });

  it("cancels a partially filled residual and releases its on-chain Order PDA", async () => {
    const session = new E2eSession();
    let store: ClobStore | undefined;
    const clients: TestWsClient[] = [];
    try {
      const relayer = await session.start("fill-settlement.json");
      store = new ClobStore(relayer.databasePath);
      await session.txline.waitForSseClient();
      const market = await openPenaltyMarket(session, store, 53, 503);
      const buyer = deterministicKeypair("partial-cancel-buyer");
      const seller = deterministicKeypair("partial-cancel-seller");
      await Promise.all([fundAndDeposit(session.context, buyer, 20_000n), fundAndDeposit(session.context, seller, 20_000n)]);
      await split(session.context, seller, market, 1_500n);
      const buyerClient = await authed(relayer.wsUrl, buyer, clients);
      const sellerClient = await authed(relayer.wsUrl, seller, clients);
      const buy = await createOrder(session.context, buyer, market, 531n, 0, 5_000, "BUY", 1_000n);
      const sell = await createOrder(session.context, seller, market, 532n, 0, 4_900, "SELL", 1_500n);
      buyerClient.send({ type: "submit_order", data: signedOrder(session.context, buyer, market.toBase58(), buy, 531n, 0, 5_000, "BUY", 1_000n) });
      await buyerClient.next("order_ack");
      sellerClient.send({ type: "submit_order", data: signedOrder(session.context, seller, market.toBase58(), sell, 532n, 0, 4_900, "SELL", 1_500n) });
      const acknowledgement = await sellerClient.next("order_ack");
      const orderId = (acknowledgement.data as { order_id: string }).order_id;
      await waitFor(() => store!.getOrder(orderId)?.status === "PARTIAL", { timeoutMs: 30_000, description: "partial sell settlement" });
      assert.equal(store.getOrder(orderId)?.remaining_quantity, 500n);
      const signature = await cancelOrder(session.context, seller, market, sell.pda);
      sellerClient.send({ type: "cancel_order", data: signedCancellation(session.context, seller, orderId, sell.pda, 532n, signature) });
      await sellerClient.next("order_cancelled");
      assert.equal(store.getOrder(orderId)?.status, "CANCELLED");
      assert.isNull(await session.context.provider.connection.getAccountInfo(sell.pda));
    } finally {
      clients.forEach(client => client.close());
      store?.close();
      await session.stop();
    }
  });

  it("cleans a resting order only after the binary market reaches a terminal resolution", async () => {
    const session = new E2eSession();
    let store: ClobStore | undefined;
    const clients: TestWsClient[] = [];
    try {
      const relayer = await session.start("fill-settlement.json");
      store = new ClobStore(relayer.databasePath);
      await session.txline.waitForSseClient();
      const market = await openPenaltyMarket(session, store, 54, 504);
      const owner = deterministicKeypair("terminal-cleanup-owner");
      await fundAndDeposit(session.context, owner, 20_000n);
      const client = await authed(relayer.wsUrl, owner, clients);
      const order = await createOrder(session.context, owner, market, 541n, 0, 5_000, "BUY");
      client.send({ type: "submit_order", data: signedOrder(session.context, owner, market.toBase58(), order, 541n, 0, 5_000, "BUY") });
      const acknowledgement = await client.next("order_ack");
      const orderId = (acknowledgement.data as { order_id: string }).order_id;
      assert.equal(store.getOrder(orderId)?.status, "OPEN");
      session.txline.publish({ id: "penalty-outcome-54", data: { FixtureId: FIXTURE_ID, Id: 54, Seq: 505, Ts: 1_700_000_054, Action: "penalty_outcome", GameState: "FirstHalf", Participant1IsHome: true, Data: { Outcome: "Scored" } } });
      await waitFor(() => store!.getMarket(market.toBase58())?.state === "RESOLVED", { timeoutMs: 30_000, description: "terminal PenaltyShot resolution" });
      await expectRejected(createOrder(session.context, owner, market, 542n, 0, 5_000, "BUY"), /MarketNotOpen|market/i);
      await waitFor(() => store!.getOrder(orderId)?.status === "CANCELLED", { timeoutMs: 30_000, description: "terminal cleanup confirmation" });
      assert.isNull(await session.context.provider.connection.getAccountInfo(order.pda), "terminal cleanup waits for the Order PDA to close");
    } finally {
      clients.forEach(client => client.close());
      store?.close();
      await session.stop();
    }
  });
});

async function authed(url: string, owner: ReturnType<typeof deterministicKeypair>, clients: TestWsClient[]): Promise<TestWsClient> {
  const client = new TestWsClient();
  clients.push(client);
  await client.connect(url);
  await client.next("welcome");
  await authenticate(client, owner);
  await client.next("private_orders");
  return client;
}

async function openPenaltyMarket(session: E2eSession, store: ClobStore, eventId: number, sequence: number): Promise<PublicKey> {
  const before = new Set(store.listMarkets().map(row => row.market));
  session.txline.publish({ id: `penalty-${eventId}`, data: { FixtureId: FIXTURE_ID, Id: eventId, Seq: sequence, Ts: 1_700_000_000 + eventId, Action: "penalty", GameState: "FirstHalf", Participant1IsHome: true } });
  await waitFor(() => store.listMarkets().filter(row => row.fixture_id === String(FIXTURE_ID) && row.market_type === MarketType.PenaltyShot && !before.has(row.market)).length === 1, { description: "fresh binary PenaltyShot market" });
  const created = store.listMarkets().filter(row => row.fixture_id === String(FIXTURE_ID) && row.market_type === MarketType.PenaltyShot && !before.has(row.market));
  assert.lengthOf(created, 1);
  return new PublicKey(created[0].market);
}

function fillCount(store: ClobStore, market: PublicKey): number {
  const row = store.db.prepare("SELECT COUNT(*) AS count FROM fills WHERE market=?").get(market.toBase58()) as { count: number | bigint };
  return Number(row.count);
}

async function expectRejected(operation: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await operation;
    assert.fail("expected on-chain instruction to reject");
  } catch (error) {
    assert.match(error instanceof Error ? error.message : String(error), pattern);
  }
}
