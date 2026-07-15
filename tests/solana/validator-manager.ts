import { ChildProcess, spawn } from "child_process";
import { Connection } from "@solana/web3.js";
import { mkdtemp, rm } from "fs/promises";
import os from "os";
import path from "path";
import { waitFor } from "../shared/wait";

export interface ValidatorManagerOptions {
  rpcPort?: number;
  faucetPort?: number;
  accounts?: ReadonlyArray<{ address: string; file: string }>;
  mint?: string;
  readinessTimeoutMs?: number;
  /** Test harness override for exercising startup failure paths. */
  command?: string;
  commandArgs?: string[];
}

/** Owns exactly one validator process and its disposable ledger. */
export class ValidatorManager {
  private process?: ChildProcess;
  private ledger?: string;
  private readonly logs: string[] = [];
  private stopped = false;
  readonly rpcPort: number;
  readonly faucetPort: number;

  constructor(private readonly options: ValidatorManagerOptions = {}) {
    // Avoid the standard developer-validator ports, which may be occupied by
    // an unrelated local stack even though this manager owns its own process.
    this.rpcPort = options.rpcPort ?? 18_899;
    this.faucetPort = options.faucetPort ?? this.rpcPort + 1;
  }

  get rpcUrl(): string { return `http://127.0.0.1:${this.rpcPort}`; }
  get logBuffer(): readonly string[] { return this.logs; }

  async start(): Promise<void> {
    if (this.process) return;
    this.stopped = false;
    this.ledger = await mkdtemp(path.join(os.tmpdir(), "kicktick-validator-"));
    // The test runner only needs RPC requestAirdrop; bind the faucet to an
    // ephemeral port so an unrelated developer faucet cannot conflict.
    const args = ["--reset", "--quiet", "--ledger", this.ledger, "--rpc-port", String(this.rpcPort), "--faucet-port", "0"];
    if (this.options.mint) args.push("--mint", this.options.mint);
    for (const account of this.options.accounts ?? []) args.push("--account", account.address, account.file);
    const child = spawn(this.options.command ?? "solana-test-validator", this.options.commandArgs ?? args, { stdio: ["ignore", "pipe", "pipe"] });
    this.process = child;
    const append = (chunk: Buffer) => {
      this.logs.push(chunk.toString());
      if (this.logs.length > 200) this.logs.shift();
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    child.once("exit", (code, signal) => { if (!this.stopped) this.logs.push(`validator exited unexpectedly (code=${code}, signal=${signal})`); });
    try {
      const connection = new Connection(this.rpcUrl, "confirmed");
      await waitFor(async () => {
        if (child.exitCode !== null) {
          await closed;
          throw new Error(this.logs.join(""));
        }
        try { return Boolean(await connection.getGenesisHash()); } catch { return false; }
      }, { timeoutMs: this.options.readinessTimeoutMs ?? 60_000, intervalMs: 250, description: "Solana validator readiness" });
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const child = this.process;
    this.process = undefined;
    if (child && child.exitCode === null) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 5_000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
        child.kill("SIGINT");
      });
    }
    if (this.ledger) await rm(this.ledger, { recursive: true, force: true });
    this.ledger = undefined;
  }
}
