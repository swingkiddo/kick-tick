import { readFile } from "fs/promises";
import path from "path";
import { AnchorEnvironment, type AnchorEnvironmentContext } from "../solana/anchor-environment";
import { MockTxLineServer } from "../txline/mock-server";
import type { TxLineScenario } from "../txline/scenario";
import { RelayerManager } from "../relayer/relayer-manager";

export class E2eSession {
  readonly anchor = new AnchorEnvironment();
  readonly txline = new MockTxLineServer();
  relayer?: RelayerManager;
  context?: AnchorEnvironmentContext;

  async start(fixture: string): Promise<RelayerManager> {
    const scenario = JSON.parse(await readFile(path.join(process.env.KICKTICK_ROOT ?? process.cwd(), "tests/fixtures/txline", fixture), "utf8")) as TxLineScenario;
    this.context = await this.anchor.start();
    await this.txline.start(scenario);
    this.relayer = new RelayerManager({ rootDir: process.env.KICKTICK_ROOT ?? process.cwd(), rpcUrl: this.context.rpcUrl, txlineUrl: this.txline.url, programId: this.context.programId.toBase58(), collateralMint: this.context.collateralMint.toBase58(), testMode: true });
    await this.relayer.start();
    return this.relayer;
  }

  async stop(): Promise<void> {
    await this.relayer?.dispose();
    await this.txline.stop();
    await this.anchor.stop();
  }
}
