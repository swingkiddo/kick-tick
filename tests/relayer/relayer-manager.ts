import { ChildProcess, spawn } from "child_process";
import { mkdtemp, readFile, rm } from "fs/promises";
import os from "os";
import path from "path";
import { deterministicKeypair } from "../shared/wallets";
import { waitFor } from "../shared/wait";
import { TEST_API_TOKEN, TEST_JWT } from "../shared/test-data";

export interface RelayerManagerOptions {
  rootDir: string;
  rpcUrl: string;
  txlineUrl: string;
  programId: string;
  collateralMint: string;
  wsPort?: number;
  /** Test harness override for controlled startup and crash scenarios. */
  entrypoint?: string;
  /** Enables the documented local-only synthetic control plane for E2E setup. */
  testMode?: boolean;
}

/** Starts the unchanged production entrypoint with only local dependencies. */
export class RelayerManager {
  private process?: ChildProcess;
  private workDir?: string;
  private readonly output: string[] = [];
  readonly wsPort: number;

  constructor(private readonly options: RelayerManagerOptions) { this.wsPort = options.wsPort ?? 18_080; }
  get wsUrl(): string { return `ws://127.0.0.1:${this.wsPort}`; }
  get logs(): string { return this.output.join(""); }
  get databasePath(): string { if (!this.workDir) throw new Error("Relayer has not started"); return path.join(this.workDir, "clob.sqlite"); }

  async start(): Promise<void> {
    if (this.process) return;
    this.workDir ??= await mkdtemp(path.join(os.tmpdir(), "kicktick-relayer-"));
    const relayerDir = path.join(this.options.rootDir, "relayer");
    const admin = deterministicKeypair("admin");
    const environment = {
      ...process.env,
      TEST_MODE: this.options.testMode ? "true" : "false", NODE_ENV: "test", SOLANA_RPC_URL: this.options.rpcUrl,
      TXLINE_API_HOST: this.options.txlineUrl, TXLINE_JWT: TEST_JWT, TXLINE_API_TOKEN: TEST_API_TOKEN,
      SOLANA_PRIVATE_KEY: Buffer.from(admin.secretKey).toString("hex"), KICKTICK_PROGRAM_ID: this.options.programId,
      COLLATERAL_MINT: this.options.collateralMint, CLOB_DB_PATH: this.databasePath, WS_PORT: String(this.wsPort),
    };
    const child = spawn("node", ["--import", "tsx", this.options.entrypoint ?? "src/index.ts"], { cwd: relayerDir, env: environment, stdio: ["ignore", "pipe", "pipe"] });
    this.process = child;
    const append = (data: Buffer) => { this.output.push(data.toString()); if (this.output.length > 400) this.output.shift(); };
    child.stdout?.on("data", append); child.stderr?.on("data", append);
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    try {
      await waitFor(async () => {
        if (child.exitCode !== null) {
          await closed;
          throw new Error(`Relayer exited during startup:\n${this.logs}`);
        }
        try { const response = await fetch(`http://127.0.0.1:${this.wsPort}`); return response.status < 500; } catch { return false; }
      }, { timeoutMs: 30_000, intervalMs: 150, description: "relayer WebSocket readiness" });
    } catch (error) { await this.stop(); throw error; }
  }

  async stop(): Promise<void> {
    const child = this.process; this.process = undefined;
    if (child?.exitCode === null) await new Promise<void>(resolve => { const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 10_000); child.once("exit", () => { clearTimeout(timer); resolve(); }); child.kill("SIGTERM"); });
  }

  async restart(options: { preserveDatabase: boolean }): Promise<void> {
    await this.stop();
    if (!options.preserveDatabase && this.workDir) {
      await rm(this.workDir, { recursive: true, force: true }); this.workDir = undefined;
    }
    await this.start();
  }

  async dispose(): Promise<void> { await this.stop(); if (this.workDir) await rm(this.workDir, { recursive: true, force: true }); this.workDir = undefined; }
  async databaseContents(): Promise<string> { return readFile(this.databasePath, "utf8"); }
}
