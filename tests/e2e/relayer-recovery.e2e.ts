import { assert } from "chai";
import { ClobStore } from "../../relayer/src/clob/store";
import { MarketType } from "../../relayer/src/domain/markets";
import { TestWsClient } from "../relayer/ws-client";
import { waitFor } from "../shared/wait";
import { E2eSession } from "./setup";

const FIXTURE_ID = 1_000_003;

describe("E2E relayer recovery", function () {
  this.timeout(1_000_000);
  const session = new E2eSession();

  after(async () => session.stop());

  it("preserves durable market state and ignores replayed TxLINE sequences after restart", async () => {
    const relayer = await session.start("relayer-recovery.json");
    const store = new ClobStore(relayer.databasePath);
    try {
      await session.txline.waitForSseClient();
      session.txline.publish({ id: "penalty-3", data: { FixtureId: FIXTURE_ID, Id: 31, Seq: 301, Ts: 1_700_000_031, Action: "penalty", GameState: "FirstHalf", Participant1IsHome: true } });
      await waitFor(() => store.listMarkets().some(m => m.fixture_id === String(FIXTURE_ID) && m.market_type === MarketType.PenaltyShot), { description: "durable market before restart" });
      const marketsBefore = store.listMarkets().filter(m => m.fixture_id === String(FIXTURE_ID));
      assert.lengthOf(marketsBefore, 1);
      assert.equal(store.getFixtureCursor(String(FIXTURE_ID))?.last_seq, 301);

      await relayer.restart({ preserveDatabase: true });
      await session.txline.waitForSseClient();
      await waitFor(() => store.listMarkets().filter(m => m.fixture_id === String(FIXTURE_ID)).length === 1, { description: "single restored market" });
      assert.equal(store.getFixtureCursor(String(FIXTURE_ID))?.last_seq, 301);

      const client = new TestWsClient();
      try {
        await client.connect(relayer.wsUrl);
        await client.next("welcome");
        client.send({ type: "subscribe_market", data: { market: marketsBefore[0].market } });
        const restored = await client.next("market_update");
        assert.deepInclude(restored.data as object, { market: marketsBefore[0].market, state: "OPEN" });
      } finally { client.close(); }

      session.txline.publish({ id: "penalty-3-replay", data: { FixtureId: FIXTURE_ID, Id: 31, Seq: 301, Ts: 1_700_000_031, Action: "penalty", GameState: "FirstHalf", Participant1IsHome: true } });
      await new Promise(resolve => setTimeout(resolve, 500));
      assert.lengthOf(store.listMarkets().filter(m => m.fixture_id === String(FIXTURE_ID)), 1);
      assert.equal(store.getFixtureCursor(String(FIXTURE_ID))?.last_seq, 301);
    } finally { store.close(); }
  });
});
