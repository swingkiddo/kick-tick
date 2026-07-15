import { assert } from "chai";
import { Connection } from "@solana/web3.js";
import path from "path";
import { AnchorEnvironment } from "../solana/anchor-environment";
import { ValidatorManager } from "../solana/validator-manager";
import { RelayerManager } from "../relayer/relayer-manager";
import { waitFor } from "../shared/wait";

const rootDir = process.env.KICKTICK_ROOT ?? process.cwd();
const fixtureEntrypoint = path.join(rootDir, "tests/fixtures/relayer/manager-entrypoint.ts");
async function expectRejected(operation: Promise<unknown>, message: string): Promise<void> {
  try {
    await operation;
    assert.fail("Expected operation to reject");
  } catch (error) {
    assert.include(error instanceof Error ? error.message : String(error), message);
  }
}
const managerOptions = (wsPort: number) => ({
  rootDir,
  rpcUrl: "http://127.0.0.1:1",
  txlineUrl: "http://127.0.0.1:1",
  programId: "11111111111111111111111111111111",
  collateralMint: "So11111111111111111111111111111111111111112",
  wsPort,
  entrypoint: fixtureEntrypoint,
});

describe("E2E lifecycle managers", function () {
  this.timeout(90_000);

  it("makes repeated validator and relayer stop calls idempotent", async () => {
    const validator = new ValidatorManager({ rpcPort: 18_951 });
    const relayer = new RelayerManager(managerOptions(18_151));
    try {
      await validator.start();
      await relayer.start();
      await Promise.all([validator.stop(), validator.stop(), relayer.stop(), relayer.stop()]);
      await validator.stop();
      await relayer.stop();
      assert.include(relayer.logs, "relayer fixture listening");
    } finally {
      await relayer.dispose();
      await validator.stop();
    }
  });

  it("cleans up validator resources when Anchor bootstrap fails", async () => {
    const rpcPort = 18_952;
    const environment = new AnchorEnvironment({ rpcPort, contractsDir: "/definitely/missing/kicktick" });
    await expectRejected(environment.start(), "spawnSync anchor ENOENT");
    await environment.stop();
    await environment.stop();
    await waitFor(async () => {
      try {
        await new Connection(`http://127.0.0.1:${rpcPort}`).getGenesisHash();
        return false;
      } catch {
        return true;
      }
    }, { timeoutMs: 5_000, intervalMs: 100, description: "failed bootstrap validator cleanup" });
  });

  it("times out readiness and preserves validator diagnostics", async () => {
    const validator = new ValidatorManager({
      rpcPort: 18_953,
      readinessTimeoutMs: 250,
      command: process.execPath,
      commandArgs: ["-e", "console.error('intentional validator readiness stall'); setInterval(() => {}, 1000)"],
    });
    try {
      await expectRejected(validator.start(), "Timed out waiting for Solana validator readiness");
      assert.include(validator.logBuffer.join(""), "intentional validator readiness stall");
    } finally {
      await validator.stop();
    }
  });

  it("reports a relayer crash with retained process logs", async () => {
    const relayer = new RelayerManager(managerOptions(18_154));
    const previousMode = process.env.RELAYER_MANAGER_FIXTURE_MODE;
    process.env.RELAYER_MANAGER_FIXTURE_MODE = "crash";
    try {
      await expectRejected(relayer.start(), "Relayer exited during startup");
      assert.include(relayer.logs, "intentional relayer fixture crash");
    } finally {
      if (previousMode === undefined) delete process.env.RELAYER_MANAGER_FIXTURE_MODE;
      else process.env.RELAYER_MANAGER_FIXTURE_MODE = previousMode;
      await relayer.dispose();
    }
  });
});
