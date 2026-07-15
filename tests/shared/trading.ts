import * as anchor from "@anchor-lang/core";
import { createAccount, mintTo } from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import nacl from "tweetnacl";
import { canonicalCancellationMessage, canonicalOrderMessage } from "../../relayer/src/clob/protocol";
import type { CancellationPayload, OrderPayload, OrderSide } from "../../relayer/src/clob/types";
import { findMarketVaultPda, findOrderPda, findPositionPda, findUserPda, findUserVaultPda, TOKEN_PROGRAM_ID } from "../solana/anchor-environment";
import { TestWsClient } from "../relayer/ws-client";

export const E2E_ORDER_QUANTITY = 1_000n;

export async function fundAndDeposit(context: any, user: Keypair, amount: bigint): Promise<void> {
  await context.provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({ fromPubkey: context.admin.publicKey, toPubkey: user.publicKey, lamports: 1_000_000_000 })));
  const tokenSource = await createAccount(context.provider.connection, context.admin, context.collateralMint, user.publicKey);
  await mintTo(context.provider.connection, context.admin, context.collateralMint, tokenSource, context.mintAuthority, amount);
  await context.program.methods.initUser().accountsStrict({ user: user.publicKey, userAccount: findUserPda(user.publicKey, context.programId), userVault: findUserVaultPda(user.publicKey, context.programId), config: context.configPda, collateralMint: context.collateralMint, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId }).signers([user]).rpc();
  await context.program.methods.deposit(new anchor.BN(amount.toString())).accountsStrict({ user: user.publicKey, userAccount: findUserPda(user.publicKey, context.programId), userVault: findUserVaultPda(user.publicKey, context.programId), userSource: tokenSource, config: context.configPda, collateralMint: context.collateralMint, tokenProgram: TOKEN_PROGRAM_ID }).signers([user]).rpc();
}

export async function createOrder(
  context: any,
  owner: Keypair,
  market: PublicKey,
  nonce: bigint,
  outcome: number,
  price: number,
  side: OrderSide = "BUY",
  quantity: bigint = E2E_ORDER_QUANTITY,
): Promise<{ pda: PublicKey; signature: string }> {
  const order = findOrderPda(owner.publicKey, nonce, context.programId);
  const signature = await context.program.methods.createOrder(side === "BUY" ? { buy: {} } : { sell: {} }, outcome, price, new anchor.BN(quantity.toString()), new anchor.BN(nonce.toString())).accountsStrict({ owner: owner.publicKey, userAccount: findUserPda(owner.publicKey, context.programId), market, order, position: findPositionPda(market, owner.publicKey, context.programId), systemProgram: SystemProgram.programId }).signers([owner]).rpc();
  return { pda: order, signature };
}

export async function split(context: any, owner: Keypair, market: PublicKey, amount: bigint): Promise<void> {
  await context.program.methods.split(new anchor.BN(amount.toString())).accountsStrict({
    user: owner.publicKey,
    userAccount: findUserPda(owner.publicKey, context.programId),
    userVault: findUserVaultPda(owner.publicKey, context.programId),
    market,
    marketVault: findMarketVaultPda(market, context.programId),
    position: findPositionPda(market, owner.publicKey, context.programId),
    config: context.configPda,
    collateralMint: context.collateralMint,
    tokenProgram: TOKEN_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  }).signers([owner]).rpc();
}

export async function authenticate(client: TestWsClient, owner: Keypair): Promise<void> {
  client.send({ type: "auth_challenge", data: { owner: owner.publicKey.toBase58() } });
  const challenge = (await client.next("auth_challenge")).data as { challenge: string };
  const bytes = Buffer.from(`kicktick-clob-auth\nowner=${owner.publicKey.toBase58()}\nchallenge=${challenge.challenge}\n`);
  client.send({ type: "auth_response", data: { owner: owner.publicKey.toBase58(), signature: Buffer.from(nacl.sign.detached(bytes, owner.secretKey)).toString("base64") } });
  await client.next("authenticated");
}

export function signedOrder(context: any, owner: Keypair, market: string, order: { pda: PublicKey; signature: string }, nonce: bigint, outcome: number, price: number, side: OrderSide = "BUY", quantity: bigint = E2E_ORDER_QUANTITY) {
  const payload: OrderPayload = { version: 1, network: "devnet", program_id: context.programId.toBase58(), market, owner: owner.publicKey.toBase58(), side, outcome_index: outcome, price_bps: price, quantity: quantity.toString(), nonce: nonce.toString(), order_pda: order.pda.toBase58(), create_tx_signature: order.signature };
  return { payload, signature: Buffer.from(nacl.sign.detached(canonicalOrderMessage(payload), owner.secretKey)).toString("base64") };
}

/** Confirms the owner-authorized on-chain cancellation before its WS acknowledgement. */
export async function cancelOrder(context: any, owner: Keypair, market: PublicKey, order: PublicKey): Promise<string> {
  return context.program.methods.cancelOrder().accountsStrict({
    owner: owner.publicKey,
    userAccount: findUserPda(owner.publicKey, context.programId),
    market,
    order,
    position: findPositionPda(market, owner.publicKey, context.programId),
  }).signers([owner]).rpc();
}

export function signedCancellation(
  context: any,
  owner: Keypair,
  orderId: string,
  orderPda: PublicKey,
  nonce: bigint,
  cancelTxSignature: string,
  expiresAt = Math.floor(Date.now() / 1_000) + 60,
) {
  const payload: CancellationPayload = {
    version: 1,
    network: "devnet",
    program_id: context.programId.toBase58(),
    owner: owner.publicKey.toBase58(),
    order_id: orderId,
    nonce: nonce.toString(),
    expires_at: expiresAt,
    order_pda: orderPda.toBase58(),
    cancel_tx_signature: cancelTxSignature,
  };
  return { payload, signature: Buffer.from(nacl.sign.detached(canonicalCancellationMessage(payload), owner.secretKey)).toString("base64") };
}
