import { assert } from "chai";
import { TestWsClient } from "../relayer/ws-client";
import { E2eSession } from "./setup";

describe("E2E market lifecycle", function () {
  this.timeout(1_000_000);
  const session = new E2eSession();

  after(async () => session.stop());

  it("starts the real relayer against local validator and authenticated TxLINE mock", async () => {
    const relayer = await session.start("market-lifecycle.json");
    const client = new TestWsClient();
    await client.connect(relayer.wsUrl);
    const welcome = await client.next("welcome");
    assert.equal(welcome.type, "welcome");
    client.close();
  });
});
