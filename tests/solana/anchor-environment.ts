import * as anchor from "@anchor-lang/core";
import { Program } from "@anchor-lang/core";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAccount, getAccount, mintTo } from "@solana/spl-token";
import { execFileSync } from "child_process";
import { mkdtemp, rm, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import { deterministicKeypair } from "../shared/wallets";
import { ValidatorManager } from "./validator-manager";
import { findConfigPda, findMarketPda as deriveMarketPda, findMarketVaultPda, findOrderPda as deriveOrderPda, findPositionPda, findUserPda, findUserVaultPda } from "./pda";

const CONTRACTS_DIR = process.env.KICKTICK_CONTRACTS_DIR ?? path.resolve(__dirname, "../../kicktick");
export const COLLATERAL_MINT = new PublicKey("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
export const TXORACLE_PROGRAM_ID = new PublicKey("6pW64gN1s2uqjHkn1unFeEjAwJkPGHoppGvS715wyP2J");
export const TOKEN_PROGRAM = TOKEN_PROGRAM_ID;
export { TOKEN_PROGRAM_ID };
export const DAILY_SCORES_MERKLE_ROOTS = PublicKey.findProgramAddressSync([Buffer.from("daily_scores_merkle_roots")], TXORACLE_PROGRAM_ID)[0];
export const MARKET_TYPE: Record<string, number> = { NextGoalSide: 0, GoalInWindow: 1, NextCorner: 2, CornerInWindow: 3, NextYellowCard: 4, YellowCardInWindow: 5, RedCardInMatch: 6, PenaltyShootoutShot: 7, PenaltyShot: 8, VARCheck: 9 };
export const MIN_DURATION = 15;
export const MAX_DURATION = 300;

export interface AnchorEnvironmentContext {
  provider: anchor.AnchorProvider;
  program: Program<any>;
  configPda: PublicKey;
  programId: PublicKey;
  collateralMint: PublicKey;
  mintAuthority: Keypair;
  admin: Keypair;
  rpcUrl: string;
}

function bnValue(value: anchor.BN | bigint): bigint { return typeof value === "bigint" ? value : BigInt(value.toString()); }
export function findMarketPda(fixtureId: anchor.BN | bigint, marketType: number, sequence: anchor.BN | bigint, programId: PublicKey): PublicKey { return deriveMarketPda(bnValue(fixtureId), marketType, bnValue(sequence), programId); }
export function findOrderPda(owner: PublicKey, nonce: anchor.BN | bigint, programId: PublicKey): PublicKey { return deriveOrderPda(owner, bnValue(nonce), programId); }

/** Explicit, idempotently stoppable local Anchor session for a test run. */
export class AnchorEnvironment {
  private validator?: ValidatorManager;
  private tempDir?: string;
  private context?: AnchorEnvironmentContext;
  private stopping?: Promise<void>;

  constructor(private readonly options: { rpcPort?: number; readinessTimeoutMs?: number; contractsDir?: string } = {}) {}

  get logs(): readonly string[] { return this.validator?.logBuffer ?? []; }

  async start(): Promise<AnchorEnvironmentContext> {
    if (this.context) return this.context;
    this.tempDir = await mkdtemp(path.join(os.tmpdir(), "kicktick-anchor-"));
    const admin = deterministicKeypair("admin");
    const mintAuthority = deterministicKeypair("mint-authority");
    const mintFixture = path.join(this.tempDir, "collateral-mint.json");
    const walletFile = path.join(this.tempDir, "admin.json");
    await writeFile(walletFile, JSON.stringify(Array.from(admin.secretKey)));
    await writeFile(mintFixture, JSON.stringify(this.mintAccountFixture(mintAuthority)));
    this.validator = new ValidatorManager({ ...this.options, mint: admin.publicKey.toBase58(), accounts: [{ address: COLLATERAL_MINT.toBase58(), file: mintFixture }] });
    try {
      await this.validator.start();
      const connection = new Connection(this.validator.rpcUrl, "confirmed");
      const balance = await connection.getBalance(admin.publicKey, "confirmed");
      if (balance < LAMPORTS_PER_SOL) throw new Error("validator genesis mint did not fund the test admin");
      // Keep the proven contract-test bootstrap: deployment consumes the
      // already-built local artifact. Building here changes the legacy setup
      // contract and rejects its existing deploy keypair before tests run.
      const contractsDir = this.options.contractsDir ?? CONTRACTS_DIR;
      execFileSync("anchor", ["deploy", "--program-name", "kicktick", "--provider.cluster", this.validator.rpcUrl, "--provider.wallet", walletFile], { cwd: contractsDir, stdio: "inherit", env: { ...process.env, ANCHOR_PROVIDER_URL: this.validator.rpcUrl, ANCHOR_WALLET: walletFile } });
      const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(admin), { commitment: "confirmed" });
      anchor.setProvider(provider);
      // Anchor's workspace proxy resolves Anchor.toml from process.cwd().
      process.chdir(contractsDir);
      const program = anchor.workspace.Kicktick as Program<any>;
      const configPda = findConfigPda(program.programId);
      if (!await connection.getAccountInfo(configPda)) {
        await program.methods.initConfig().accountsStrict({ admin: admin.publicKey, config: configPda, collateralMint: COLLATERAL_MINT, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId }).rpc();
      }
      this.context = { provider, program, configPda, programId: program.programId, collateralMint: COLLATERAL_MINT, mintAuthority, admin, rpcUrl: this.validator.rpcUrl };
      return this.context;
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      // web3.js keeps a reconnect timer for its internal RPC WebSocket. Close
      // it before its validator disappears so the compatibility suite can
      // release Node's event loop after Mocha has completed.
      const rpcWebSocket = (this.context?.provider.connection as any)?._rpcWebSocket;
      rpcWebSocket?.close();
      this.context = undefined;
      await this.validator?.stop();
      this.validator = undefined;
      if (this.tempDir) await rm(this.tempDir, { recursive: true, force: true });
      this.tempDir = undefined;
    })();
    return this.stopping;
  }

  async createFundedTokenAccount(owner: Keypair, amount: bigint): Promise<PublicKey> {
    const context = await this.start();
    const account = await createAccount(context.provider.connection, context.admin, COLLATERAL_MINT, owner.publicKey);
    if (amount) await mintTo(context.provider.connection, context.admin, COLLATERAL_MINT, account, context.mintAuthority, amount);
    return account;
  }

  async tokenBalance(account: PublicKey): Promise<bigint> {
    const context = await this.start();
    return (await getAccount(context.provider.connection, account)).amount;
  }

  private mintAccountFixture(authority: Keypair): object {
    const data = Buffer.alloc(82);
    data.writeUInt32LE(1, 0); authority.publicKey.toBuffer().copy(data, 4);
    data.writeBigUInt64LE(0n, 36); data.writeUInt8(6, 44); data.writeUInt8(1, 45); data.writeUInt32LE(0, 46);
    return { pubkey: COLLATERAL_MINT.toBase58(), account: { lamports: 1_461_600, data: [data.toString("base64"), "base64"], owner: TOKEN_PROGRAM_ID.toBase58(), executable: false, rentEpoch: 0 } };
  }
}

/**
 * Creates the old contract-suite surface without starting it at module import.
 * `kicktick/tests/setup.ts` is the only compatibility adapter that invokes it.
 */
export function createCompatibilitySetup() {
  const environment = new AnchorEnvironment();
  const setupExports: Partial<AnchorEnvironmentContext> = {};
  const setupReady = environment.start();
  void setupReady.then(context => Object.assign(setupExports, context));
  return {
    environment,
    setupReady,
    setupExports,
    createFundedTokenAccount: (owner: Keypair, amount: bigint) => environment.createFundedTokenAccount(owner, amount),
    tokenBalance: (account: PublicKey) => environment.tokenBalance(account),
  };
}

export function loadWallet(name: string): Keypair {
  const walletsDir = process.env.KICKTICK_TEST_WALLETS_DIR ?? path.resolve(CONTRACTS_DIR, "tests/wallets");
  // This helper preserves legacy tests only; new E2E test wallets use named seeds.
  const raw = require("fs").readFileSync(path.join(walletsDir, `${name}.json`), "utf8");
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
}
export { findConfigPda, findMarketVaultPda, findPositionPda, findUserPda, findUserVaultPda };
