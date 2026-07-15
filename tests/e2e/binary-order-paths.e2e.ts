import { assert } from "chai";
import { getAccount } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { ClobStore } from "../../relayer/src/clob/store";
import { MarketType } from "../../relayer/src/domain/markets";
import { TestWsClient } from "../relayer/ws-client";
import { authenticate, createOrder, fundAndDeposit, signedOrder, split } from "../shared/trading";
import { deterministicKeypair } from "../shared/wallets";
import { waitFor } from "../shared/wait";
import { findMarketVaultPda, findPositionPda, findUserPda, findUserVaultPda } from "../solana/anchor-environment";
import { E2eSession } from "./setup";

const FIXTURE_ID = 1_000_002;

describe("E2E binary order settlement paths", function () {
  this.timeout(1_000_000);
  let session: E2eSession;
  let store: ClobStore;

  beforeEach(async () => {
    session = new E2eSession();
    const relayer = await session.start("fill-settlement.json");
    store = new ClobStore(relayer.databasePath);
    await session.txline.waitForSseClient();
  });
  afterEach(async () => { store?.close(); await session?.stop(); });

  it("settles DIRECT partial → residual → full fill at maker prices and cleans filled orders", async () => {
    const market = await openPenaltyMarket(41, 401);
    const buyer = deterministicKeypair("direct-buyer");
    const seller = deterministicKeypair("direct-seller");
    await fundAndDeposit(session.context, buyer, 20_000n);
    await fundAndDeposit(session.context, seller, 20_000n);
    await split(session.context, seller, market, 1_500n);
    const buy = await createOrder(session.context, buyer, market, 411n, 0, 5_000, "BUY", 1_000n);
    const sell = await createOrder(session.context, seller, market, 412n, 0, 4_900, "SELL", 1_500n);
    await submit(market, buyer, buy, 411n, 0, 5_000, "BUY", 1_000n);
    await submit(market, seller, sell, 412n, 0, 4_900, "SELL", 1_500n);

    const fill = await confirmed(market);
    assert.equal(fill.kind, "DIRECT");
    assert.equal(fill.quantity, 1_000n);
    assert.deepEqual(fill.prices_bps, [5_000], "the first-arriving BUY is maker and receives price improvement");
    assert.equal(store.getMarket(market.toBase58())?.chain_fill_sequence, 1n);
    const residual = store.listOpenOrders(market.toBase58()).find(order => order.order_pda === sell.pda.toBase58());
    assert.include(residual, { side: "SELL", status: "OPEN" });
    assert.equal(residual!.remaining_quantity, 500n);
    const buyerPosition = await session.context.program.account.position.fetch(findPositionPda(market, buyer.publicKey, session.context.programId));
    const sellerPosition = await session.context.program.account.position.fetch(findPositionPda(market, seller.publicKey, session.context.programId));
    assert.equal(buyerPosition.shares[0].toString(), "1000");
    assert.equal(sellerPosition.shares[0].toString(), "500");
    assert.equal(sellerPosition.lockedShares[0].toString(), "500");

    const secondBuyer = deterministicKeypair("direct-second-buyer");
    await fundAndDeposit(session.context, secondBuyer, 20_000n);
    const secondBuy = await createOrder(session.context, secondBuyer, market, 413n, 0, 5_500, "BUY", 500n);
    await submit(market, secondBuyer, secondBuy, 413n, 0, 5_500, "BUY", 500n);
    const second = await confirmed(market, 1);
    assert.equal(second.kind, "DIRECT");
    assert.equal(second.quantity, 500n);
    assert.deepEqual(second.prices_bps, [4_900], "resting residual retains time priority as maker");
    assert.equal(store.getMarket(market.toBase58())?.chain_fill_sequence, 2n);
    await assertMarketVault(market, 1_500n);
    await Promise.all([assertUserCustody(buyer), assertUserCustody(seller), assertUserCustody(secondBuyer)]);
    await waitFor(async () =>
      (await session.context.provider.connection.getAccountInfo(buy.pda)) === null
      && (await session.context.provider.connection.getAccountInfo(sell.pda)) === null
      && (await session.context.provider.connection.getAccountInfo(secondBuy.pda)) === null,
    { timeoutMs: 30_000, description: "DIRECT filled Order PDA cleanup" });
    const finalSeller = await session.context.program.account.position.fetch(findPositionPda(market, seller.publicKey, session.context.programId));
    assert.equal(finalSeller.shares[0].toString(), "0");
    assert.equal(finalSeller.lockedShares[0].toString(), "0");
  });

  it("settles complementary SELL orders as MERGE with YES/NO positions and SQLite sequence aligned", async () => {
    const market = await openPenaltyMarket(42, 402);
    const yes = deterministicKeypair("merge-yes");
    const no = deterministicKeypair("merge-no");
    await fundAndDeposit(session.context, yes, 20_000n);
    await fundAndDeposit(session.context, no, 20_000n);
    await split(session.context, yes, market, 1_000n);
    await split(session.context, no, market, 1_000n);
    const yesOrder = await createOrder(session.context, yes, market, 421n, 0, 4_500, "SELL");
    const noOrder = await createOrder(session.context, no, market, 422n, 1, 4_500, "SELL");
    await submit(market, yes, yesOrder, 421n, 0, 4_500, "SELL");
    await submit(market, no, noOrder, 422n, 1, 4_500, "SELL");

    const fill = await confirmed(market);
    assert.equal(fill.kind, "MERGE");
    assert.deepEqual(fill.prices_bps, [4_500, 4_500]);
    assert.equal(store.getMarket(market.toBase58())?.chain_fill_sequence, 1n);
    const chainMarket = await session.context.program.account.market.fetch(market);
    assert.equal(chainMarket.fillSequence.toString(), "1");
    assert.equal(chainMarket.collateral.toString(), "1000");
    const yesPosition = await session.context.program.account.position.fetch(findPositionPda(market, yes.publicKey, session.context.programId));
    const noPosition = await session.context.program.account.position.fetch(findPositionPda(market, no.publicKey, session.context.programId));
    assert.equal(yesPosition.shares[0].toString(), "0");
    assert.equal(noPosition.shares[1].toString(), "0");
    assert.equal(yesPosition.lockedShares[0].toString(), "0");
    assert.equal(noPosition.lockedShares[1].toString(), "0");
  });

  it("settles over-crossing MINT orders through partial and residual fills while conserving collateral", async () => {
    const market = await openPenaltyMarket(43, 403);
    const yes = deterministicKeypair("mint-yes");
    const no = deterministicKeypair("mint-no");
    const nextYes = deterministicKeypair("mint-next-yes");
    await Promise.all([fundAndDeposit(session.context, yes, 20_000n), fundAndDeposit(session.context, no, 20_000n), fundAndDeposit(session.context, nextYes, 20_000n)]);
    const yesFirst = await createOrder(session.context, yes, market, 431n, 0, 6_000, "BUY", 1_000n);
    const noOrder = await createOrder(session.context, no, market, 432n, 1, 5_000, "BUY", 1_500n);
    await submit(market, yes, yesFirst, 431n, 0, 6_000, "BUY", 1_000n);
    await submit(market, no, noOrder, 432n, 1, 5_000, "BUY", 1_500n);
    const first = await confirmed(market);
    assert.equal(first.kind, "MINT");
    assert.equal(first.quantity, 1_000n);
    assert.deepEqual(first.prices_bps, [6_000, 4_000], "maker price determines a complete-set price pair");
    const residual = store.listOpenOrders(market.toBase58()).find(order => order.order_pda === noOrder.pda.toBase58());
    assert.include(residual, { side: "BUY", status: "OPEN" });
    assert.equal(residual!.remaining_quantity, 500n);

    const yesSecond = await createOrder(session.context, nextYes, market, 433n, 0, 5_500, "BUY", 500n);
    await submit(market, nextYes, yesSecond, 433n, 0, 5_500, "BUY", 500n);
    const second = await confirmed(market, 1);
    assert.equal(second.kind, "MINT");
    assert.equal(second.quantity, 500n);
    assert.equal(store.getMarket(market.toBase58())?.chain_fill_sequence, 2n);
    const chainMarket = await session.context.program.account.market.fetch(market);
    assert.equal(chainMarket.collateral.toString(), "1500");
    assert.equal(chainMarket.fillSequence.toString(), "2");
    await assertMarketVault(market, 1_500n);
    await Promise.all([assertUserCustody(yes), assertUserCustody(no), assertUserCustody(nextYes)]);
    const yesPosition = await session.context.program.account.position.fetch(findPositionPda(market, yes.publicKey, session.context.programId));
    const noPosition = await session.context.program.account.position.fetch(findPositionPda(market, no.publicKey, session.context.programId));
    const nextYesPosition = await session.context.program.account.position.fetch(findPositionPda(market, nextYes.publicKey, session.context.programId));
    assert.equal(yesPosition.shares[0].toString(), "1000");
    assert.equal(nextYesPosition.shares[0].toString(), "500");
    assert.equal(noPosition.shares[1].toString(), "1500");
  });

  it("settles partial MERGE fills in YES/NO order and preserves integer payout conservation", async () => {
    const market = await openPenaltyMarket(44, 404);
    const yes = deterministicKeypair("merge-partial-yes");
    const no = deterministicKeypair("merge-partial-no");
    const nextYes = deterministicKeypair("merge-partial-next-yes");
    await Promise.all([fundAndDeposit(session.context, yes, 20_000n), fundAndDeposit(session.context, no, 20_000n), fundAndDeposit(session.context, nextYes, 20_000n)]);
    await Promise.all([split(session.context, yes, market, 101n), split(session.context, no, market, 202n), split(session.context, nextYes, market, 101n)]);
    const yesOrder = await createOrder(session.context, yes, market, 441n, 0, 4_500, "SELL", 101n);
    const noOrder = await createOrder(session.context, no, market, 442n, 1, 4_500, "SELL", 202n);
    await submit(market, yes, yesOrder, 441n, 0, 4_500, "SELL", 101n);
    await submit(market, no, noOrder, 442n, 1, 4_500, "SELL", 202n);
    const first = await confirmed(market);
    assert.equal(first.kind, "MERGE");
    assert.equal(first.quantity, 101n);
    const residual = store.listOpenOrders(market.toBase58()).find(order => order.order_pda === noOrder.pda.toBase58());
    assert.equal(residual?.remaining_quantity, 101n, "NO residual is retained after a partial merge");
    const nextYesOrder = await createOrder(session.context, nextYes, market, 443n, 0, 4_500, "SELL", 101n);
    await submit(market, nextYes, nextYesOrder, 443n, 0, 4_500, "SELL", 101n);
    const second = await confirmed(market, 1);
    assert.equal(second.kind, "MERGE");
    assert.equal(second.quantity, 101n);
    assert.equal(store.getMarket(market.toBase58())?.chain_fill_sequence, 2n);
    // 404 collateral was split and exactly 202 was merged; odd quantities
    // exercise integer payout rounding while the vault/liability invariant
    // remains exact.
    await assertMarketVault(market, 202n);
    await Promise.all([assertUserCustody(yes), assertUserCustody(no), assertUserCustody(nextYes)]);
    const yesPosition = await session.context.program.account.position.fetch(findPositionPda(market, yes.publicKey, session.context.programId));
    const noPosition = await session.context.program.account.position.fetch(findPositionPda(market, no.publicKey, session.context.programId));
    const nextYesPosition = await session.context.program.account.position.fetch(findPositionPda(market, nextYes.publicKey, session.context.programId));
    assert.equal(yesPosition.lockedShares[0].toString(), "0");
    assert.equal(noPosition.lockedShares[1].toString(), "0");
    assert.equal(nextYesPosition.lockedShares[0].toString(), "0");
  });

  it("serializes concurrent crossing submissions at consecutive market fill sequences", async () => {
    const market = await openPenaltyMarket(45, 405);
    const owners = ["concurrent-yes-1", "concurrent-no-1", "concurrent-yes-2", "concurrent-no-2"].map(deterministicKeypair);
    await Promise.all(owners.map(owner => fundAndDeposit(session.context, owner, 20_000n)));
    const orders = await Promise.all([
      createOrder(session.context, owners[0], market, 451n, 0, 5_000, "BUY"),
      createOrder(session.context, owners[1], market, 452n, 1, 5_000, "BUY"),
      createOrder(session.context, owners[2], market, 453n, 0, 5_000, "BUY"),
      createOrder(session.context, owners[3], market, 454n, 1, 5_000, "BUY"),
    ]);
    const clients = await Promise.all(owners.map(async owner => {
      const client = new TestWsClient();
      await client.connect(session.relayer!.wsUrl);
      await client.next("welcome");
      await authenticate(client, owner);
      await client.next("private_orders");
      return client;
    }));
    try {
      clients.forEach((client, index) => client.send({ type: "submit_order", data: signedOrder(session.context, owners[index], market.toBase58(), orders[index], BigInt(451 + index), index % 2, 5_000, "BUY") }));
      await Promise.all(clients.map(client => client.next("order_ack")));
      await confirmed(market, 1);
      const fills = store.db.prepare("SELECT market_sequence, status FROM fills WHERE market=? ORDER BY CAST(market_sequence AS INTEGER)").all(market.toBase58()) as Array<{ market_sequence: string; status: string }>;
      assert.deepEqual(fills.map(fill => fill.market_sequence), ["0", "1"]);
      assert.deepEqual(fills.map(fill => fill.status), ["CONFIRMED", "CONFIRMED"]);
      assert.equal(store.getMarket(market.toBase58())?.chain_fill_sequence, 2n);
      assert.equal((await session.context.program.account.market.fetch(market)).fillSequence.toString(), "2");
    } finally { clients.forEach(client => client.close()); }
  });

  it("settles the mirrored DIRECT path for outcome NO", async () => {
    const market = await openPenaltyMarket(46, 406);
    const buyer = deterministicKeypair("direct-no-buyer");
    const seller = deterministicKeypair("direct-no-seller");
    await Promise.all([fundAndDeposit(session.context, buyer, 20_000n), fundAndDeposit(session.context, seller, 20_000n)]);
    await split(session.context, seller, market, 1_000n);
    const buy = await createOrder(session.context, buyer, market, 461n, 1, 5_000, "BUY");
    const sell = await createOrder(session.context, seller, market, 462n, 1, 4_900, "SELL");
    await submit(market, buyer, buy, 461n, 1, 5_000, "BUY");
    await submit(market, seller, sell, 462n, 1, 4_900, "SELL");
    const fill = await confirmed(market);
    assert.equal(fill.kind, "DIRECT");
    assert.equal(fill.outcome_index, 1);
    const position = await session.context.program.account.position.fetch(findPositionPda(market, buyer.publicKey, session.context.programId));
    assert.equal(position.shares[1].toString(), "1000");
    await assertMarketVault(market, 1_000n);
  });

  async function openPenaltyMarket(eventId: number, sequence: number): Promise<PublicKey> {
    // TxLINE event IDs are not market sequences.  Observe persistence before
    // publishing the event and select the sole new binary PenaltyShot record.
    const before = new Set(store.listMarkets().map(row => row.market));
    session.txline.publish({ id: `penalty-${eventId}`, data: { FixtureId: FIXTURE_ID, Id: eventId, Seq: sequence, Ts: 1_700_000_000 + eventId, Action: "penalty", GameState: "FirstHalf", Participant1IsHome: true } });
    await waitFor(() => store.listMarkets().filter(row =>
      row.fixture_id === String(FIXTURE_ID) && row.market_type === MarketType.PenaltyShot && !before.has(row.market),
    ).length === 1, { description: `new PenaltyShot market for TxLINE event ${eventId}` });
    const markets = store.listMarkets().filter(row =>
      row.fixture_id === String(FIXTURE_ID) && row.market_type === MarketType.PenaltyShot && !before.has(row.market),
    );
    assert.lengthOf(markets, 1, "exactly one persisted market is created for a penalty event");
    return new PublicKey(markets[0].market);
  }

  async function submit(market: PublicKey, owner: ReturnType<typeof deterministicKeypair>, order: { pda: PublicKey; signature: string }, nonce: bigint, outcome: number, price: number, side: "BUY" | "SELL", quantity = 1_000n): Promise<void> {
    const client = new TestWsClient();
    try {
      await client.connect(session.relayer!.wsUrl);
      await client.next("welcome");
      await authenticate(client, owner);
      client.send({ type: "submit_order", data: signedOrder(session.context, owner, market.toBase58(), order, nonce, outcome, price, side, quantity) });
      assert.equal((await client.next("order_ack")).type, "order_ack");
    } finally { client.close(); }
  }

  async function confirmed(market: PublicKey, offset = 0) {
    await waitFor(() => {
      const row = store.db.prepare("SELECT id FROM fills WHERE market=? AND status='CONFIRMED' ORDER BY created_at LIMIT 1 OFFSET ?").get(market.toBase58(), offset) as { id?: string } | undefined;
      return row?.id ? store.getFill(row.id) : undefined;
    }, { timeoutMs: 30_000, description: "confirmed binary fill" });
    const row = store.db.prepare("SELECT id FROM fills WHERE market=? AND status='CONFIRMED' ORDER BY created_at LIMIT 1 OFFSET ?").get(market.toBase58(), offset) as { id: string };
    return store.getFill(row.id)!;
  }

  async function assertMarketVault(market: PublicKey, collateral: bigint): Promise<void> {
    const chain = await session.context.program.account.market.fetch(market);
    const vault = await getAccount(session.context.provider.connection, findMarketVaultPda(market, session.context.programId));
    assert.equal(BigInt(chain.collateral.toString()), collateral, "market collateral agrees with the expected fill result");
    assert.equal(vault.amount, collateral, "market token vault agrees with on-chain market collateral");
  }

  async function assertUserCustody(owner: ReturnType<typeof deterministicKeypair>): Promise<void> {
    const account = await session.context.program.account.userAccount.fetch(findUserPda(owner.publicKey, session.context.programId));
    const vault = await getAccount(session.context.provider.connection, findUserVaultPda(owner.publicKey, session.context.programId));
    const ledger = BigInt(account.availableBalance.toString()) + BigInt(account.reservedBalance.toString());
    assert.equal(vault.amount, ledger, "available plus reserved balance equals the user's collateral vault");
  }
});
