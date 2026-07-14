import { PublicKey } from "@solana/web3.js";

export const findConfigPda = (programId: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("config")], programId)[0];
const u64le = (value: bigint) => { const out = Buffer.alloc(8); out.writeBigUInt64LE(value); return out; };
export const findUserPda = (owner: PublicKey, programId: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("user"), owner.toBuffer()], programId)[0];
export const findUserVaultPda = (owner: PublicKey, programId: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("user_vault"), owner.toBuffer()], programId)[0];
export const findMarketPda = (fixtureId: bigint, marketType: number, sequence: bigint, programId: PublicKey) => PublicKey.findProgramAddressSync([
  Buffer.from("market"), u64le(fixtureId), Buffer.from([marketType]), u64le(sequence),
], programId)[0];
export const findMarketVaultPda = (market: PublicKey, programId: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("market_vault"), market.toBuffer()], programId)[0];
export const findPositionPda = (market: PublicKey, owner: PublicKey, programId: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("position"), market.toBuffer(), owner.toBuffer()], programId)[0];
export const findOrderPda = (owner: PublicKey, nonce: bigint, programId: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("order"), owner.toBuffer(), u64le(nonce)], programId)[0];
