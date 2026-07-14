import { assert } from "chai";
import { PublicKey } from "@solana/web3.js";
import { TestWsClient } from "../relayer/ws-client";
import { ClobStore } from "../../relayer/src/clob/store";
import { MarketType } from "../../relayer/src/domain/markets";
import { waitFor } from "../shared/wait";
import { E2eSession } from "./setup";

describe("E2E market lifecycle", function () {
  this.timeout(1_000_000);
  const session = new E2eSession();

  after(async () => session.stop());

  it("creates, locks, and resolves a VARCheck market from live TxLINE SSE", async () => {
    const relayer = await session.start("market-lifecycle.json");
    const context = session.context!;
    const fixtureId = 1_000_001;
    const store = new ClobStore(relayer.databasePath);
    const client = new TestWsClient();
    try {
      try {
        await session.txline.waitForSseClient();
      } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : error}\nTxLINE requests: ${session.txline.requests.join(", ")}\nRelayer logs:\n${relayer.logs}`);
      }
      await client.connect(relayer.wsUrl);
      assert.equal((await client.next("welcome")).type, "welcome");
      client.send({ type: "subscribe_match", data: { fixtureId } });

      session.txline.publish({
        id: "var-1",
        data: {
          FixtureId: fixtureId, Id: 11, Seq: 101, Ts: 1_700_000_001,
          Action: "var", GameState: "FirstHalf", Participant1IsHome: true,
          Data: { Type: "Goal" },
        },
      });

      try {
        await waitFor(() => store.listMarkets().some(entry =>
          entry.fixture_id === String(fixtureId) && entry.market_type === MarketType.VARCheck && entry.state === "OPEN",
        ), {
          description: "persisted open VARCheck market",
        });
      } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : error}\nRelayer logs:\n${relayer.logs}`);
      }
      const market = store.listMarkets().find(entry =>
        entry.fixture_id === String(fixtureId) && entry.market_type === MarketType.VARCheck,
      )!;
      client.send({ type: "subscribe_market", data: { market: market.market } });
      const opened = await client.next("market_update");
      assert.deepInclude(opened.data as object, { market: market.market, state: "OPEN", market_type: MarketType.VARCheck });

      session.txline.publish({
        id: "var-end-1",
        data: {
          FixtureId: fixtureId, Id: 12, Seq: 102, Ts: 1_700_000_002,
          Action: "var_end", GameState: "FirstHalf", Participant1IsHome: true,
          Data: { Outcome: "Overturned" },
        },
      });

      await waitFor(() => store.getMarket(market.market)?.state === "RESOLVED", {
        description: "persisted resolved VARCheck market",
      });
      await waitFor(() => store.getMarketAction(`${market.market}:resolve_market_offchain`)?.status === "CONFIRMED", {
        description: "confirmed SQLite VARCheck resolution action",
      });
      const resolved = await client.nextMatching("market_update", message =>
        (message.data as { market?: string; state?: string } | undefined)?.market === market.market
        && (message.data as { state?: string } | undefined)?.state === "RESOLVED",
      );
      assert.deepInclude(resolved.data as object, { market: market.market, state: "RESOLVED", market_type: MarketType.VARCheck });

      const fixtureSeed = Buffer.alloc(8);
      fixtureSeed.writeBigUInt64LE(BigInt(fixtureId));
      const match = PublicKey.findProgramAddressSync([Buffer.from("match"), fixtureSeed], context.programId)[0];
      const onChainMatch = await context.program.account.match.fetch(match);
      const onChainMarket = await context.program.account.market.fetch(new PublicKey(market.market));
      assert.equal(onChainMatch.fixtureId.toString(), String(fixtureId));
      assert.equal(Object.keys(onChainMarket.status)[0], "resolved");
      assert.equal(onChainMarket.winner, 0);
      assert.equal(store.getFixtureCursor(String(fixtureId))?.last_seq, 102);
      assert.equal(store.getMarketAction(`${market.market}:open_market`)?.status, "CONFIRMED");
      assert.equal(store.getMarketAction(`${market.market}:resolve_market_offchain`)?.status, "CONFIRMED");
    } finally {
      client.close();
      store.close();
    }
  });
});
