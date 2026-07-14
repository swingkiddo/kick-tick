import { expect } from "chai";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ClobLifecycle } from "../src/clob/lifecycle";
import { ClobStore } from "../src/clob/store";
import { MarketActionExecutor } from "../src/market/action-executor";
import { MarketType } from "../src/domain/markets";
import { TriggerAction } from "../src/market/triggers";
import { ParticipantProofBlockedError } from "../src/settlement/errors";
import { ProofNotReadyError } from "../src/settlement/proof-gatherer";

describe("MarketActionExecutor", () => {
  let store: ClobStore;
  let calls: TriggerAction[];
  let executor: MarketActionExecutor;
  let programId: PublicKey;

  beforeEach(() => {
    store = new ClobStore(":memory:");
    calls = [];
    programId = Keypair.generate().publicKey;
    executor = new MarketActionExecutor(
      store,
      new ClobLifecycle(store, { lock: async () => undefined }),
      { drain: async () => undefined },
      { executeAction: async (action) => { calls.push(action); return "signature"; } },
      programId,
    );
  });

  afterEach(() => store.close());

  const open = (): Extract<TriggerAction, { type: "open_market" }> => ({
    type: "open_market", fixtureId: 42, matchPda: "match", marketSeq: 1,
    marketType: MarketType.NextGoalSide, lockSeconds: 15, deadlineSeconds: 90,
  });

  it("creates a market once before accepting its resolution", async () => {
    const action = open();
    await executor.enqueue([action, action]);
    expect(calls).to.have.length(1);

    const resolve: TriggerAction = {
      type: "resolve_market_onchain", fixtureId: 42, matchPda: "match", marketSeq: 1,
      marketType: MarketType.NextGoalSide, settlementSeq: 99,
    };
    await executor.enqueue([resolve]);

    const market = store.listMarkets()[0];
    expect(market.state).to.equal("RESOLVED");
    expect(store.listMarketActions(["CONFIRMED"]).map((record) => record.action_type)).to.deep.equal(["OPEN", "RESOLVE_ONCHAIN"]);
    expect(store.getMarketAction(`${market.market}:resolve_market_onchain`)?.settlement_sequence).to.equal(99);
    expect(calls.map((call) => call.type)).to.deep.equal(["open_market", "resolve_market_onchain"]);

    const resolvedAt = market.updated_at;
    await executor.recover({ getMarketState: async () => "RESOLVED" });
    expect(calls.map((call) => call.type)).to.deep.equal(["open_market", "resolve_market_onchain"]);
    expect(store.getMarket(market.market)?.updated_at).to.equal(resolvedAt);
  });

  it("does not mark a market resolved when resolution failed", async () => {
    const action = open();
    await executor.enqueue([action]);
    calls = [];
    const failing = new MarketActionExecutor(
      store,
      new ClobLifecycle(store, { lock: async () => undefined }),
      { drain: async () => undefined },
      { executeAction: async () => { throw new Error("proof unavailable"); } },
      programId,
    );
    const resolve: TriggerAction = {
      type: "resolve_market_onchain", fixtureId: 42, matchPda: "match", marketSeq: 1,
      marketType: MarketType.NextGoalSide, settlementSeq: 99,
    };
    await failing.enqueue([resolve]).then(
      () => expect.fail("resolution should fail"),
      (error: Error) => expect(error.message).to.equal("proof unavailable"),
    );
    const market = store.listMarkets()[0];
    expect(market.state).to.equal("LOCKED");
    expect(store.listMarketActions(["FAILED"])).to.have.length(1);
  });

  it("keeps a blocked participant proof and its settlement cursor durable", async () => {
    await executor.enqueue([open()]);
    store.advanceFixtureCursor("42", 123);
    const blocked = new MarketActionExecutor(
      store,
      new ClobLifecycle(store, { lock: async () => undefined }),
      { drain: async () => undefined },
      { executeAction: async () => { throw new ParticipantProofBlockedError("opposite_participant", "participant mismatch"); } },
      programId,
    );
    const resolve: TriggerAction = {
      type: "resolve_market_onchain", fixtureId: 42, matchPda: "match", marketSeq: 1,
      marketType: MarketType.NextGoalSide, settlementSeq: 99, targetStatKey: 1,
    };

    await blocked.enqueue([resolve]).then(
      () => expect.fail("resolution should be blocked"),
      (error: ParticipantProofBlockedError) => expect(error.reason).to.equal("opposite_participant"),
    );

    const market = store.listMarkets()[0];
    const record = store.getMarketAction(`${market.market}:resolve_market_onchain`);
    expect(market.state).to.equal("LOCKED");
    expect(record).to.include({ status: "BLOCKED", error: "participant mismatch" });
    expect(JSON.parse(record?.payload_json ?? "null")).to.deep.equal(resolve);
    expect(store.getFixtureCursor("42")?.last_seq).to.equal(123);
  });

  it("replays a durable resolution only while the on-chain market is still locked", async () => {
    const action = open();
    await executor.enqueue([action]);
    const market = store.listMarkets()[0];
    store.upsertMarket({ ...market, state: "LOCKED" });
    const resolve: TriggerAction = {
      type: "resolve_market_onchain", fixtureId: 42, matchPda: "match", marketSeq: 1,
      marketType: MarketType.NextGoalSide, settlementSeq: 99,
    };
    store.insertMarketAction({
      id: `${market.market}:resolve_market_onchain`, fixture_id: "42", market: market.market,
      action_type: "RESOLVE_ONCHAIN", payload_json: JSON.stringify(resolve), status: "FAILED",
    });

    calls = [];
    await executor.recover({ getMarketState: async () => "LOCKED" });

    expect(calls.map((call) => call.type)).to.deep.equal(["resolve_market_onchain"]);
    expect(store.listMarkets()[0].state).to.equal("RESOLVED");
    expect(store.getMarketAction(`${market.market}:resolve_market_onchain`)).to.include({ status: "CONFIRMED" });
  });

  it("retries the persisted sequence and never substitutes a newer fixture cursor", async () => {
    await executor.enqueue([open()]);
    const market = store.listMarkets()[0];
    const requested: TriggerAction = {
      type: "resolve_market_onchain", fixtureId: 42, matchPda: "match", marketSeq: 1,
      marketType: MarketType.NextGoalSide, settlementSeq: 99,
    };
    const attempts: TriggerAction[] = [];
    let proofReady = false;
    const retrying = new MarketActionExecutor(
      store,
      new ClobLifecycle(store, { lock: async () => undefined }),
      { drain: async () => undefined },
      {
        executeAction: async (action) => {
          attempts.push(action);
          if (!proofReady) {
            throw new ProofNotReadyError("proof not ready", {
              status: 404, body: "processed scores record could not be found", fixtureId: 42, seq: 99, statKey: 1,
            });
          }
          return "signature";
        },
      },
      programId,
      { marketStateReader: { getMarketState: async () => "LOCKED" } },
    );

    await retrying.enqueue([requested]).then(
      () => expect.fail("missing exact proof should block"),
      (error: ProofNotReadyError) => expect(error.seq).to.equal(99),
    );
    expect(store.getMarketAction(`${market.market}:resolve_market_onchain`)).to.include({
      status: "BLOCKED", settlement_sequence: 99,
    });

    store.advanceFixtureCursor("42", 123);
    proofReady = true;
    await retrying.enqueue([{ ...requested, settlementSeq: 123 }]);

    expect(attempts.map((action) => action.type === "resolve_market_onchain" ? action.settlementSeq : null)).to.deep.equal([99, 99]);
    expect(store.getFixtureCursor("42")?.last_seq).to.equal(123);
    expect(JSON.parse(store.getMarketAction(`${market.market}:resolve_market_onchain`)!.payload_json).settlementSeq).to.equal(99);
  });

  it("finishes recovery from Resolved before reconciliation and stays idempotent after restart", async () => {
    await executor.enqueue([open()]);
    const market = store.listMarkets()[0];
    store.upsertMarket({ ...market, state: "LOCKED" });
    const resolve: TriggerAction = {
      type: "resolve_market_onchain", fixtureId: 42, matchPda: "match", marketSeq: 1,
      marketType: MarketType.NextGoalSide, settlementSeq: 99,
    };
    store.insertMarketAction({
      id: `${market.market}:resolve_market_onchain`, fixture_id: "42", market: market.market,
      action_type: "RESOLVE_ONCHAIN", settlement_sequence: 99,
      payload_json: JSON.stringify(resolve), status: "RUNNING",
    });

    calls = [];
    await executor.recover({ getMarketState: async () => "RESOLVED" });

    expect(calls).to.deep.equal([]);
    expect(store.getMarket(market.market)?.state).to.equal("RESOLVED");
    expect(store.getMarketAction(`${market.market}:resolve_market_onchain`)?.status).to.equal("CONFIRMED");

    const restarted = new MarketActionExecutor(
      store,
      new ClobLifecycle(store, { lock: async () => undefined }),
      { drain: async () => undefined },
      { executeAction: async (action) => { calls.push(action); return "unexpected-signature"; } },
      programId,
    );
    await restarted.recover({ getMarketState: async () => "RESOLVED" });

    expect(calls).to.deep.equal([]);
    expect(store.getMarket(market.market)?.state).to.equal("RESOLVED");
    expect(store.listMarketActions(["CONFIRMED"]).filter(record => record.action_type === "RESOLVE_ONCHAIN")).to.have.length(1);
  });
});
