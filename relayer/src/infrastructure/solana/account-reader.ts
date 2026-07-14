import { PublicKey } from "@solana/web3.js";
import type { MarketRecord } from "../../domain/markets";
import type { OnChainMatch } from "../../domain/matches";
import { AnchorClientError, ConfigLayoutVersionError, PositionLayoutVersionError } from "./errors";
import type { SolanaContext } from "./context";
import type { PdaFactory } from "./pda-factory";

const POSITION_ACCOUNT_LENGTH = 126;
const CONFIG_ACCOUNT_LENGTH = 242;
const POSITION_DISCRIMINATOR = Buffer.from([170, 188, 143, 228, 122, 64, 247, 208]);

export interface OnChainPosition {
  owner: PublicKey;
  market: PublicKey;
  shares: readonly bigint[];
  lockedShares: readonly bigint[];
  activeOrders: number;
  claimed: boolean;
  bump: number;
}

export function decodePositionAccount(data: Buffer): OnChainPosition {
  if (data.length !== POSITION_ACCOUNT_LENGTH) throw new PositionLayoutVersionError(data.length);
  if (!data.subarray(0, 8).equals(POSITION_DISCRIMINATOR)) {
    throw new AnchorClientError("invalid Position account discriminator");
  }
  const readU64 = (offset: number): bigint => data.readBigUInt64LE(offset);
  return {
    owner: new PublicKey(data.subarray(8, 40)),
    market: new PublicKey(data.subarray(40, 72)),
    shares: [readU64(72), readU64(80), readU64(88)],
    lockedShares: [readU64(96), readU64(104), readU64(112)],
    activeOrders: data.readUInt32LE(120),
    claimed: data[124] === 1,
    bump: data[125],
  };
}

export function assertConfigAccountLayout(data: Buffer): void {
  if (data.length !== CONFIG_ACCOUNT_LENGTH) throw new ConfigLayoutVersionError(data.length);
}

export class AccountReader {
  constructor(private readonly context: SolanaContext, private readonly pdas: PdaFactory) {}
  async fetchConfig(): Promise<any> {
    const address = this.pdas.config()[0];
    const info = await this.context.connection.getAccountInfo(address, "confirmed");
    if (!info) throw new AnchorClientError(`Config ${address.toBase58()} does not exist`);
    assertConfigAccountLayout(info.data);
    return this.context.program.coder.accounts.decode("Config", info.data);
  }
  async fetchMatch(match: PublicKey): Promise<any> { return (this.context.program.account as any).match.fetch(match); }
  private decodeMatch(publicKey: PublicKey, account: any): OnChainMatch {
    const status = typeof account.status === "string" ? account.status : Object.keys(account.status ?? {})[0] ?? "unknown";
    return { fixtureId: Number(account.fixtureId), matchPda: publicKey, status: status.toUpperCase(), homeTeam: String(account.homeTeam ?? ""), awayTeam: String(account.awayTeam ?? ""), competitionId: Number(account.competitionId ?? 0), createdAt: Number(account.createdAt ?? 0) };
  }
  async fetchMatchRecord(match: PublicKey): Promise<OnChainMatch> { return this.decodeMatch(match, await this.fetchMatch(match)); }
  async listMatches(): Promise<OnChainMatch[]> {
    const accounts = await (this.context.program.account as any).match.all();
    return accounts.map((entry: any) => this.decodeMatch(entry.publicKey, entry.account));
  }
  async getMarketState(address: string): Promise<MarketRecord["state"]> {
    const account = await (this.context.program.account as any).market.fetch(new PublicKey(address));
    const variant = typeof account.status === "string" ? account.status : Object.keys(account.status ?? {})[0];
    const states: Record<string, MarketRecord["state"]> = { open: "OPEN", locked: "LOCKED", resolved: "RESOLVED", voided: "VOIDED" };
    const state = states[variant];
    if (!state) throw new AnchorClientError(`unknown on-chain market status ${String(variant)}`);
    return state;
  }
  async getMarketParams(address: string): Promise<{ period: number; baselineA: number; baselineB: number }> {
    const account = await (this.context.program.account as any).market.fetch(new PublicKey(address));
    return { period: Number(account.params.period), baselineA: Number(account.params.baselineA ?? account.params.baseline_a), baselineB: Number(account.params.baselineB ?? account.params.baseline_b) };
  }
  async getNextFillSequence(market: string): Promise<bigint> {
    const account = await (this.context.program.account as any).market.fetch(new PublicKey(market));
    return BigInt(account.fillSequence?.toString?.() ?? account.fill_sequence?.toString?.() ?? "0");
  }
  async getPosition(market: string, owner: string): Promise<OnChainPosition | undefined> {
    const marketKey = new PublicKey(market);
    const ownerKey = new PublicKey(owner);
    const address = this.pdas.position(marketKey, ownerKey)[0];
    const info = await this.context.connection.getAccountInfo(address, "confirmed");
    if (!info) return undefined;
    const position = decodePositionAccount(info.data);
    if (!position.market.equals(marketKey) || !position.owner.equals(ownerKey)) {
      throw new AnchorClientError(`Position ${address.toBase58()} does not match requested market and owner`);
    }
    return position;
  }
  async getPositionActiveOrders(market: string, owner: string): Promise<number | undefined> {
    return (await this.getPosition(market, owner))?.activeOrders;
  }
  async orderExists(order: string): Promise<boolean> { return (await this.context.connection.getAccountInfo(new PublicKey(order), "confirmed")) !== null; }
}
