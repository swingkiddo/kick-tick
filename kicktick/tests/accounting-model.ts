import * as anchor from '@anchor-lang/core';
import { Program } from '@anchor-lang/core';
import { Keypair, PublicKey, SystemProgram, Transaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { transfer } from '@solana/spl-token';
import { assert } from 'chai';

import { Kicktick } from '../target/types/kicktick';
import {
  COLLATERAL_MINT,
  MARKET_TYPE,
  TOKEN_PROGRAM_ID,
  createFundedTokenAccount,
  findMarketPda,
  findMarketVaultPda,
  findOrderPda,
  findPositionPda,
  findUserPda,
  findUserVaultPda,
  loadWallet,
  setupExports,
  setupReady,
  tokenBalance,
} from './setup';

type Side = 'buy' | 'sell';
type Status = 'open' | 'partial' | 'filled' | 'cancelled';
type MarketStatus = 'open' | 'locked' | 'resolved' | 'voided';

interface UserModel {
  wallet: Keypair;
  source: PublicKey;
  available: bigint;
  reserved: bigint;
  vault: bigint;
}

interface PositionModel {
  owner: string;
  shares: [bigint, bigint];
  locked: [bigint, bigint];
  activeOrders: number;
  claimed: boolean;
  closed: boolean;
}

interface OrderModel {
  owner: string;
  market: string;
  nonce: bigint;
  side: Side;
  outcome: 0 | 1;
  price: number;
  quantity: bigint;
  remaining: bigint;
  reserved: bigint;
  status: Status;
  closed: boolean;
}

interface MarketModel {
  key: PublicKey;
  vaultKey: PublicKey;
  fixtureId: anchor.BN;
  marketSeq: anchor.BN;
  status: MarketStatus;
  winner: number | null;
  collateral: bigint;
  vault: bigint;
  volume: bigint;
  fillSequence: bigint;
  openPositions: bigint;
  positions: Map<string, PositionModel>;
}

const bn = (value: bigint | number): anchor.BN => new anchor.BN(value.toString());
const key = (value: PublicKey): string => value.toBase58();
const ceilCost = (quantity: bigint, price: number): bigint =>
  (quantity * BigInt(price) + 9_999n) / 10_000n;
const floorCost = (quantity: bigint, price: number): bigint =>
  (quantity * BigInt(price)) / 10_000n;

function variant(value: Record<string, unknown>): string {
  return Object.keys(value)[0];
}

class XorShift32 {
  constructor(private state: number) {
    if (state === 0) this.state = 0x6d2b79f5;
  }

  next(): number {
    let value = this.state | 0;
    value ^= value << 13;
    value ^= value >>> 17;
    value ^= value << 5;
    this.state = value | 0;
    return value >>> 0;
  }

  pick<T>(values: readonly T[]): T {
    return values[this.next() % values.length];
  }
}

describe('KT-INV model-based accounting', () => {
  let provider: anchor.AnchorProvider;
  let program: Program<Kicktick>;
  let configPda: PublicKey;
  const users = new Map<string, UserModel>();
  const markets = new Map<string, MarketModel>();
  const orders = new Map<string, OrderModel>();
  const actionLog: string[] = [];
  const seed = Number(process.env.KICKTICK_MODEL_SEED ?? '12648430') >>> 0;
  const rng = new XorShift32(seed);

  before(async () => {
    await setupReady;
    provider = setupExports.provider!;
    program = setupExports.program!;
    configPda = setupExports.configPda!;

    const wallets = ['wallet-07', 'wallet-08', 'wallet-09'].map(loadWallet);
    for (const wallet of wallets) {
      await provider.sendAndConfirm(
        new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: provider.wallet.publicKey,
            toPubkey: wallet.publicKey,
            lamports: 2 * LAMPORTS_PER_SOL,
          }),
        ),
      );
      const source = await createFundedTokenAccount(wallet, 100_000n);
      await program.methods
        .initUser()
        .accounts({
          user: wallet.publicKey,
          userAccount: findUserPda(wallet.publicKey, program.programId),
          userVault: findUserVaultPda(wallet.publicKey, program.programId),
          config: configPda,
          collateralMint: COLLATERAL_MINT,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([wallet])
        .rpc();
      users.set(key(wallet.publicKey), {
        wallet,
        source,
        available: 0n,
        reserved: 0n,
        vault: 0n,
      });
    }
  });

  async function createMarket(offset: number, duration = 300): Promise<MarketModel> {
    const fixtureId = bn(3_000_000_000n + BigInt(seed) * 10n + BigInt(offset));
    const marketSeq = bn(offset);
    const market = findMarketPda(fixtureId, MARKET_TYPE.VARCheck, marketSeq, program.programId);
    const marketVault = findMarketVaultPda(market, program.programId);
    await program.methods
      .initMarket(
        fixtureId,
        { varCheck: {} },
        marketSeq,
        { participant: 1, period: 0, baselineA: 0, baselineB: 0 },
        bn(duration),
      )
      .accounts({
        authority: provider.wallet.publicKey,
        config: configPda,
        market,
        marketVault,
        collateralMint: COLLATERAL_MINT,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    const model: MarketModel = {
      key: market,
      vaultKey: marketVault,
      fixtureId,
      marketSeq,
      status: 'open',
      winner: null,
      collateral: 0n,
      vault: 0n,
      volume: 0n,
      fillSequence: 0n,
      openPositions: 0n,
      positions: new Map(),
    };
    markets.set(key(market), model);
    await assertAll(`init market ${offset}`);
    return model;
  }

  function position(market: MarketModel, owner: PublicKey): PositionModel {
    const ownerKey = key(owner);
    let value = market.positions.get(ownerKey);
    if (!value) {
      value = {
        owner: ownerKey,
        shares: [0n, 0n],
        locked: [0n, 0n],
        activeOrders: 0,
        claimed: false,
        closed: false,
      };
      market.positions.set(ownerKey, value);
      market.openPositions += 1n;
    }
    return value;
  }

  async function step(name: string, operation: () => Promise<unknown>, update: () => void) {
    actionLog.push(name);
    try {
      await operation();
      update();
      await assertAll(name);
    } catch (error) {
      throw new Error(
        `model seed=${seed} failed after [${actionLog.join(' -> ')}]: ${String(error)}`,
      );
    }
  }

  async function deposit(user: UserModel, amount: bigint) {
    await step(
      `deposit(${key(user.wallet.publicKey).slice(0, 6)},${amount})`,
      () =>
        program.methods
          .deposit(bn(amount))
          .accounts({
            user: user.wallet.publicKey,
            userAccount: findUserPda(user.wallet.publicKey, program.programId),
            userVault: findUserVaultPda(user.wallet.publicKey, program.programId),
            userSource: user.source,
            config: configPda,
            collateralMint: COLLATERAL_MINT,
            tokenProgram: TOKEN_PROGRAM_ID,
          })
          .signers([user.wallet])
          .rpc(),
      () => {
        user.available += amount;
        user.vault += amount;
      },
    );
  }

  async function withdraw(user: UserModel, amount: bigint) {
    await step(
      `withdraw(${key(user.wallet.publicKey).slice(0, 6)},${amount})`,
      () =>
        program.methods
          .withdraw(bn(amount))
          .accounts({
            user: user.wallet.publicKey,
            userAccount: findUserPda(user.wallet.publicKey, program.programId),
            userVault: findUserVaultPda(user.wallet.publicKey, program.programId),
            userDestination: user.source,
            config: configPda,
            collateralMint: COLLATERAL_MINT,
            tokenProgram: TOKEN_PROGRAM_ID,
          })
          .signers([user.wallet])
          .rpc(),
      () => {
        user.available -= amount;
        user.vault -= amount;
      },
    );
  }

  async function split(market: MarketModel, user: UserModel, amount: bigint) {
    await step(
      `split(${amount})`,
      () =>
        program.methods
          .split(bn(amount))
          .accounts({
            user: user.wallet.publicKey,
            userAccount: findUserPda(user.wallet.publicKey, program.programId),
            userVault: findUserVaultPda(user.wallet.publicKey, program.programId),
            market: market.key,
            marketVault: market.vaultKey,
            position: findPositionPda(market.key, user.wallet.publicKey, program.programId),
            config: configPda,
            collateralMint: COLLATERAL_MINT,
            tokenProgram: TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .signers([user.wallet])
          .rpc(),
      () => {
        const pos = position(market, user.wallet.publicKey);
        user.available -= amount;
        user.vault -= amount;
        pos.shares[0] += amount;
        pos.shares[1] += amount;
        market.collateral += amount;
        market.vault += amount;
      },
    );
  }

  async function merge(market: MarketModel, user: UserModel, amount: bigint) {
    await step(
      `merge(${amount})`,
      () =>
        program.methods
          .merge(bn(amount))
          .accounts({
            user: user.wallet.publicKey,
            userAccount: findUserPda(user.wallet.publicKey, program.programId),
            userVault: findUserVaultPda(user.wallet.publicKey, program.programId),
            market: market.key,
            marketVault: market.vaultKey,
            position: findPositionPda(market.key, user.wallet.publicKey, program.programId),
            config: configPda,
            collateralMint: COLLATERAL_MINT,
            tokenProgram: TOKEN_PROGRAM_ID,
          })
          .signers([user.wallet])
          .rpc(),
      () => {
        const pos = position(market, user.wallet.publicKey);
        pos.shares[0] -= amount;
        pos.shares[1] -= amount;
        user.available += amount;
        user.vault += amount;
        market.collateral -= amount;
        market.vault -= amount;
      },
    );
  }

  async function createOrder(
    market: MarketModel,
    user: UserModel,
    nonce: bigint,
    side: Side,
    outcome: 0 | 1,
    price: number,
    quantity: bigint,
  ): Promise<OrderModel> {
    const orderKey = findOrderPda(user.wallet.publicKey, bn(nonce), program.programId);
    const model: OrderModel = {
      owner: key(user.wallet.publicKey),
      market: key(market.key),
      nonce,
      side,
      outcome,
      price,
      quantity,
      remaining: quantity,
      reserved: side === 'buy' ? ceilCost(quantity, price) : 0n,
      status: 'open',
      closed: false,
    };
    await step(
      `create ${side}(${outcome},${price},${quantity})`,
      () =>
        program.methods
          .createOrder(side === 'buy' ? { buy: {} } : { sell: {} }, outcome, price, bn(quantity), bn(nonce))
          .accounts({
            owner: user.wallet.publicKey,
            userAccount: findUserPda(user.wallet.publicKey, program.programId),
            market: market.key,
            order: orderKey,
            position: findPositionPda(market.key, user.wallet.publicKey, program.programId),
            systemProgram: SystemProgram.programId,
          })
          .signers([user.wallet])
          .rpc(),
      () => {
        const pos = position(market, user.wallet.publicKey);
        if (side === 'buy') {
          user.available -= model.reserved;
          user.reserved += model.reserved;
        } else {
          pos.locked[outcome] += quantity;
        }
        pos.activeOrders += 1;
        orders.set(key(orderKey), model);
      },
    );
    return model;
  }

  function orderPda(order: OrderModel): PublicKey {
    const user = users.get(order.owner)!;
    return findOrderPda(user.wallet.publicKey, bn(order.nonce), program.programId);
  }

  function consume(order: OrderModel, quantity: bigint, cost: bigint) {
    const user = users.get(order.owner)!;
    const market = markets.get(order.market)!;
    const pos = market.positions.get(order.owner)!;
    order.remaining -= quantity;
    if (order.side === 'buy') {
      order.reserved -= cost;
      user.reserved -= cost;
      if (order.remaining === 0n && order.reserved > 0n) {
        user.reserved -= order.reserved;
        user.available += order.reserved;
        order.reserved = 0n;
      }
    }
    if (order.remaining === 0n) {
      order.status = 'filled';
      pos.activeOrders -= 1;
    } else {
      order.status = 'partial';
    }
  }

  async function cancelOrder(order: OrderModel) {
    const user = users.get(order.owner)!;
    const market = markets.get(order.market)!;
    await step(
      `cancel(${order.nonce})`,
      () =>
        program.methods
          .cancelOrder()
          .accounts({
            owner: user.wallet.publicKey,
            userAccount: findUserPda(user.wallet.publicKey, program.programId),
            market: market.key,
            order: orderPda(order),
            position: findPositionPda(market.key, user.wallet.publicKey, program.programId),
          })
          .signers([user.wallet])
          .rpc(),
      () => releaseOrder(order),
    );
  }

  function releaseOrder(order: OrderModel) {
    const user = users.get(order.owner)!;
    const market = markets.get(order.market)!;
    const pos = market.positions.get(order.owner)!;
    if (order.side === 'buy') {
      user.reserved -= order.reserved;
      user.available += order.reserved;
      order.reserved = 0n;
    } else {
      pos.locked[order.outcome] -= order.remaining;
    }
    pos.activeOrders -= 1;
    order.status = 'cancelled';
    order.closed = true;
  }

  function fillCost(order: OrderModel, quantity: bigint, price: number): bigint {
    return ceilCost(order.remaining, price) - ceilCost(order.remaining - quantity, price);
  }

  async function completeSetFill(
    market: MarketModel,
    first: OrderModel,
    second: OrderModel,
    quantity: bigint,
  ) {
    const participants = [first, second].map((order) => {
      const user = users.get(order.owner)!;
      return [
        findUserPda(user.wallet.publicKey, program.programId),
        findUserVaultPda(user.wallet.publicKey, program.programId),
        orderPda(order),
        findPositionPda(market.key, user.wallet.publicKey, program.programId),
      ];
    });
    const sequence = market.fillSequence;
    await step(
      `complete fill(seq=${sequence},q=${quantity})`,
      () =>
        program.methods
          .settleCompleteSet(bn(sequence), [first.price, second.price], bn(quantity))
          .accounts({
            relayer: provider.wallet.publicKey,
            config: configPda,
            market: market.key,
            marketVault: market.vaultKey,
            collateralMint: COLLATERAL_MINT,
            tokenProgram: TOKEN_PROGRAM_ID,
          })
          .remainingAccounts(
            participants.flat().map((pubkey) => ({ pubkey, isWritable: true, isSigner: false })),
          )
          .rpc(),
      () => {
        const costs = [fillCost(first, quantity, first.price), fillCost(second, quantity, second.price)];
        let total = costs[0] + costs[1];
        if (total < quantity) costs[0] += quantity - total;
        if (total > quantity) {
          let excess = total - quantity;
          const reduction = costs[1] < excess ? costs[1] : excess;
          costs[1] -= reduction;
          excess -= reduction;
          costs[0] -= excess;
        }
        for (let index = 0; index < 2; index += 1) {
          const order = index === 0 ? first : second;
          const user = users.get(order.owner)!;
          const pos = market.positions.get(order.owner)!;
          consume(order, quantity, costs[index]);
          user.vault -= costs[index];
          pos.shares[index as 0 | 1] += quantity;
        }
        market.collateral += quantity;
        market.vault += quantity;
        market.volume += quantity;
        market.fillSequence += 1n;
      },
    );
  }

  async function shareFill(
    market: MarketModel,
    buyerOrder: OrderModel,
    sellerOrder: OrderModel,
    quantity: bigint,
  ) {
    const buyer = users.get(buyerOrder.owner)!;
    const seller = users.get(sellerOrder.owner)!;
    const outcome = buyerOrder.outcome;
    const sequence = market.fillSequence;
    const price = buyerOrder.price;
    await step(
      `share fill(seq=${sequence},q=${quantity})`,
      () =>
        program.methods
          .settleShareTrade(bn(sequence), outcome, price, bn(quantity))
          .accounts({
            relayer: provider.wallet.publicKey,
            config: configPda,
            market: market.key,
            collateralMint: COLLATERAL_MINT,
            tokenProgram: TOKEN_PROGRAM_ID,
            buyer: buyer.wallet.publicKey,
            buyerAccount: findUserPda(buyer.wallet.publicKey, program.programId),
            buyerVault: findUserVaultPda(buyer.wallet.publicKey, program.programId),
            buyerPosition: findPositionPda(market.key, buyer.wallet.publicKey, program.programId),
            buyerOrder: orderPda(buyerOrder),
            seller: seller.wallet.publicKey,
            sellerAccount: findUserPda(seller.wallet.publicKey, program.programId),
            sellerVault: findUserVaultPda(seller.wallet.publicKey, program.programId),
            sellerPosition: findPositionPda(market.key, seller.wallet.publicKey, program.programId),
            sellerOrder: orderPda(sellerOrder),
          })
          .rpc(),
      () => {
        const cost = fillCost(buyerOrder, quantity, price);
        consume(buyerOrder, quantity, cost);
        consume(sellerOrder, quantity, 0n);
        buyer.vault -= cost;
        seller.vault += cost;
        seller.available += cost;
        const buyerPos = market.positions.get(buyerOrder.owner)!;
        const sellerPos = market.positions.get(sellerOrder.owner)!;
        sellerPos.shares[outcome] -= quantity;
        sellerPos.locked[outcome] -= quantity;
        buyerPos.shares[outcome] += quantity;
        market.volume += quantity;
        market.fillSequence += 1n;
      },
    );
  }

  function mergeAccounts(market: MarketModel, yesOrder: OrderModel, noOrder: OrderModel) {
    const yesSeller = users.get(yesOrder.owner)!;
    const noSeller = users.get(noOrder.owner)!;
    return {
      relayer: provider.wallet.publicKey,
      config: configPda,
      market: market.key,
      marketVault: market.vaultKey,
      collateralMint: COLLATERAL_MINT,
      tokenProgram: TOKEN_PROGRAM_ID,
      yes: {
        owner: yesSeller.wallet.publicKey,
        account: findUserPda(yesSeller.wallet.publicKey, program.programId),
        vault: findUserVaultPda(yesSeller.wallet.publicKey, program.programId),
        position: findPositionPda(market.key, yesSeller.wallet.publicKey, program.programId),
        order: orderPda(yesOrder),
      },
      no: {
        owner: noSeller.wallet.publicKey,
        account: findUserPda(noSeller.wallet.publicKey, program.programId),
        vault: findUserVaultPda(noSeller.wallet.publicKey, program.programId),
        position: findPositionPda(market.key, noSeller.wallet.publicKey, program.programId),
        order: orderPda(noOrder),
      },
    };
  }

  async function mergeFill(
    market: MarketModel,
    yesOrder: OrderModel,
    noOrder: OrderModel,
    quantity: bigint,
  ) {
    const sequence = market.fillSequence;
    await step(
      `merge fill(seq=${sequence},q=${quantity})`,
      () => program.methods
        .settleMerge(bn(sequence), bn(quantity))
        .accounts(mergeAccounts(market, yesOrder, noOrder))
        .rpc(),
      () => {
        const yesSeller = users.get(yesOrder.owner)!;
        const noSeller = users.get(noOrder.owner)!;
        const yesPayout = quantity - floorCost(quantity, noOrder.price);
        const noPayout = floorCost(quantity, noOrder.price);
        consume(yesOrder, quantity, 0n);
        consume(noOrder, quantity, 0n);
        const yesPosition = market.positions.get(yesOrder.owner)!;
        const noPosition = market.positions.get(noOrder.owner)!;
        yesPosition.shares[0] -= quantity;
        yesPosition.locked[0] -= quantity;
        noPosition.shares[1] -= quantity;
        noPosition.locked[1] -= quantity;
        yesSeller.available += yesPayout;
        yesSeller.vault += yesPayout;
        noSeller.available += noPayout;
        noSeller.vault += noPayout;
        market.collateral -= quantity;
        market.vault -= quantity;
        market.volume += quantity;
        market.fillSequence += 1n;
      },
    );
  }

  async function expectRejected(name: string, operation: () => Promise<unknown>, expected: string) {
    const before = await chainSnapshot();
    const modelBefore = modelSnapshot();
    let rejected = false;
    actionLog.push(`reject:${name}`);
    try {
      await operation();
    } catch (error) {
      rejected = true;
      assert.include(String(error), expected, `seed=${seed} rejection`);
    }
    assert.isTrue(rejected, `seed=${seed}: ${name} must reject`);
    assert.deepEqual(await chainSnapshot(), before, 'rejected action changed on-chain state');
    assert.equal(modelSnapshot(), modelBefore, 'rejected action changed model state');
    await assertAll(name);
  }

  async function lock(market: MarketModel) {
    await step(
      `lock(${market.marketSeq})`,
      () =>
        program.methods.lockMarket().accounts({
          authority: provider.wallet.publicKey,
          config: configPda,
          market: market.key,
        }).rpc(),
      () => { market.status = 'locked'; },
    );
  }

  async function voidMarket(market: MarketModel) {
    await step(
      `void(${market.marketSeq})`,
      () => program.methods.voidMarket().accounts({ authority: provider.wallet.publicKey, config: configPda, market: market.key }).rpc(),
      () => { market.status = 'voided'; },
    );
  }

  async function resolve(market: MarketModel, winner: 0 | 1) {
    await step(
      `resolve(${winner})`,
      () => program.methods.resolveMarketOffchain(winner).accounts({ relayer: provider.wallet.publicKey, config: configPda, market: market.key }).rpc(),
      () => { market.status = 'resolved'; market.winner = winner; },
    );
  }

  async function cleanupOrder(order: OrderModel) {
    const user = users.get(order.owner)!;
    const market = markets.get(order.market)!;
    await step(
      `expire/cleanup(${order.nonce})`,
      () => program.methods.cleanupOrder().accounts({
        owner: user.wallet.publicKey,
        userAccount: findUserPda(user.wallet.publicKey, program.programId),
        market: market.key,
        order: orderPda(order),
        position: findPositionPda(market.key, user.wallet.publicKey, program.programId),
      }).rpc(),
      () => releaseOrder(order),
    );
  }

  async function claimAndCleanup(market: MarketModel, user: UserModel) {
    const pos = market.positions.get(key(user.wallet.publicKey));
    if (!pos || pos.closed) return;
    const payout = market.status === 'resolved'
      ? pos.shares[market.winner as 0 | 1]
      : (pos.shares[0] * 5_000n) / 10_000n + (pos.shares[1] * 5_000n) / 10_000n;
    await step(
      `claim(${key(user.wallet.publicKey).slice(0, 6)},${payout})`,
      () => program.methods.claim().accounts({
        user: user.wallet.publicKey,
        userAccount: findUserPda(user.wallet.publicKey, program.programId),
        userVault: findUserVaultPda(user.wallet.publicKey, program.programId),
        market: market.key,
        marketVault: market.vaultKey,
        config: configPda,
        collateralMint: COLLATERAL_MINT,
        tokenProgram: TOKEN_PROGRAM_ID,
        position: findPositionPda(market.key, user.wallet.publicKey, program.programId),
      }).signers([user.wallet]).rpc(),
      () => {
        pos.claimed = true;
        user.available += payout;
        user.vault += payout;
        market.collateral -= payout;
        market.vault -= payout;
      },
    );
    await step(
      `cleanup position(${key(user.wallet.publicKey).slice(0, 6)})`,
      () => program.methods.cleanupPosition().accounts({
        relayer: provider.wallet.publicKey,
        config: configPda,
        market: market.key,
        positionOwner: user.wallet.publicKey,
        position: findPositionPda(market.key, user.wallet.publicKey, program.programId),
      }).rpc(),
      () => {
        pos.closed = true;
        market.openPositions -= 1n;
      },
    );
  }

  function modelSnapshot(): string {
    return JSON.stringify({
      users: [...users.entries()].map(([owner, user]) => [owner, user.available.toString(), user.reserved.toString(), user.vault.toString()]),
      markets: [...markets.entries()].map(([market, value]) => [market, value.status, value.collateral.toString(), value.vault.toString(), value.fillSequence.toString()]),
      orders: [...orders.entries()].map(([order, value]) => [order, value.remaining.toString(), value.reserved.toString(), value.status, value.closed]),
    });
  }

  async function chainSnapshot(): Promise<string> {
    const snapshot: unknown[] = [];
    for (const [owner, user] of users) {
      const account: any = await program.account.userAccount.fetch(findUserPda(user.wallet.publicKey, program.programId));
      snapshot.push([owner, account.availableBalance.toString(), account.reservedBalance.toString(), (await tokenBalance(findUserVaultPda(user.wallet.publicKey, program.programId))).toString()]);
    }
    for (const [marketKey, market] of markets) {
      const account: any = await program.account.market.fetch(market.key);
      snapshot.push([marketKey, variant(account.status), account.collateral.toString(), account.totalVolume.toString(), account.fillSequence.toString(), account.openPositions.toString(), (await tokenBalance(market.vaultKey)).toString()]);
      for (const owner of market.positions.keys()) {
        const user = users.get(owner)!;
        const accountInfo: any = await program.account.position.fetchNullable(findPositionPda(market.key, user.wallet.publicKey, program.programId));
        snapshot.push([marketKey, owner, accountInfo && [accountInfo.shares.map(String), accountInfo.lockedShares.map(String), accountInfo.activeOrders, accountInfo.claimed]]);
      }
    }
    for (const [orderKey] of orders) {
      const account: any = await program.account.orderAccount.fetchNullable(new PublicKey(orderKey));
      snapshot.push([orderKey, account && [account.remainingQuantity.toString(), account.reservedCollateral.toString(), variant(account.status)]]);
    }
    return JSON.stringify(snapshot);
  }

  async function assertAll(context: string) {
    for (const [owner, user] of users) {
      const actual: any = await program.account.userAccount.fetch(findUserPda(user.wallet.publicKey, program.programId));
      const vault = await tokenBalance(findUserVaultPda(user.wallet.publicKey, program.programId));
      assert.equal(actual.availableBalance.toString(), user.available.toString(), `${context}: available`);
      assert.equal(actual.reservedBalance.toString(), user.reserved.toString(), `${context}: reserved`);
      assert.equal(vault.toString(), user.vault.toString(), `${context}: vault`);
      assert.isAtMost(Number(user.available + user.reserved), Number(vault), `KT-INV-CUSTODY-001 ${owner}`);
      const activeBuyReserve = [...orders.values()]
        .filter((order) => order.owner === owner && order.side === 'buy' && !order.closed && ['open', 'partial'].includes(order.status))
        .reduce((sum, order) => sum + order.reserved, 0n);
      assert.equal(activeBuyReserve.toString(), user.reserved.toString(), `KT-INV-ORDER-001 ${owner}`);
    }

    for (const market of markets.values()) {
      const actual: any = await program.account.market.fetch(market.key);
      assert.equal(variant(actual.status), market.status, `${context}: status`);
      assert.equal(actual.collateral.toString(), market.collateral.toString(), `${context}: collateral`);
      assert.equal(actual.totalVolume.toString(), market.volume.toString(), `${context}: volume`);
      assert.equal(actual.fillSequence.toString(), market.fillSequence.toString(), `KT-INV-FILL-001 ${context}`);
      assert.equal(actual.openPositions.toString(), market.openPositions.toString(), `${context}: open positions`);
      const vault = await tokenBalance(market.vaultKey);
      assert.equal(vault.toString(), market.vault.toString(), `${context}: market vault`);
      assert.isAtMost(Number(market.collateral), Number(vault), 'KT-INV-MARKET-001');

      const totals: [bigint, bigint] = [0n, 0n];
      let unclaimedLiability = 0n;
      for (const [owner, pos] of market.positions) {
        if (pos.closed) {
          assert.isNull(await program.account.position.fetchNullable(findPositionPda(market.key, users.get(owner)!.wallet.publicKey, program.programId)), `${context}: cleaned position`);
          continue;
        }
        const actualPos: any = await program.account.position.fetch(findPositionPda(market.key, users.get(owner)!.wallet.publicKey, program.programId));
        for (const outcome of [0, 1] as const) {
          assert.equal(actualPos.shares[outcome].toString(), pos.shares[outcome].toString(), `${context}: shares`);
          assert.equal(actualPos.lockedShares[outcome].toString(), pos.locked[outcome].toString(), `${context}: locked`);
          assert.isAtMost(Number(pos.locked[outcome]), Number(pos.shares[outcome]), 'KT-INV-SHARE-001');
          totals[outcome] += pos.shares[outcome];
        }
        assert.equal(actualPos.activeOrders, pos.activeOrders, `KT-INV-ORDER-002 ${context}`);
        assert.equal(actualPos.claimed, pos.claimed, `${context}: claimed`);
        const activeOrders = [...orders.values()].filter((order) => order.market === key(market.key) && order.owner === owner && !order.closed && ['open', 'partial'].includes(order.status)).length;
        assert.equal(pos.activeOrders, activeOrders, `KT-INV-ORDER-002 ${owner}`);
        if (!pos.claimed && market.status === 'resolved') unclaimedLiability += pos.shares[market.winner as 0 | 1];
        if (!pos.claimed && market.status === 'voided') unclaimedLiability += (pos.shares[0] * 5_000n) / 10_000n + (pos.shares[1] * 5_000n) / 10_000n;
      }
      if (['open', 'locked'].includes(market.status)) {
        assert.equal(totals[0].toString(), totals[1].toString(), 'KT-INV-SET-001 share conservation');
        assert.equal(totals[0].toString(), market.collateral.toString(), 'KT-INV-SET-001 collateral backing');
      } else {
        assert.isAtMost(Number(unclaimedLiability), Number(market.collateral), 'KT-INV-CLAIM-001');
      }
    }

    for (const [orderKey, order] of orders) {
      const actual: any = await program.account.orderAccount.fetchNullable(new PublicKey(orderKey));
      if (order.closed) {
        assert.isNull(actual, `${context}: closed order`);
      } else {
        assert.equal(actual.remainingQuantity.toString(), order.remaining.toString(), `${context}: remaining`);
        assert.equal(actual.reservedCollateral.toString(), order.reserved.toString(), `${context}: order reserve`);
        assert.equal(variant(actual.status), order.status, `${context}: order status`);
      }
    }
  }

  it('replays randomized collateral, order, fill, CTF, and terminal paths', async () => {
    const allUsers = [...users.values()];
    for (const user of allUsers) await deposit(user, BigInt(rng.pick([18_000, 20_000, 22_000])));

    const surplusUser = allUsers[0];
    const userSurplus = 37n;
    await transfer(
      provider.connection,
      surplusUser.wallet,
      surplusUser.source,
      findUserVaultPda(surplusUser.wallet.publicKey, program.programId),
      surplusUser.wallet,
      userSurplus,
    );
    surplusUser.vault += userSurplus;
    await assertAll('unsolicited user-vault surplus is not credited');
    assert.equal(
      (surplusUser.vault - surplusUser.available - surplusUser.reserved).toString(),
      userSurplus.toString(),
      'unsolicited user surplus remains outside the ledger',
    );

    for (let index = 0; index < 4; index += 1) {
      const user = rng.pick(allUsers);
      const amount = BigInt(rng.pick([100, 200, 300]));
      if (rng.next() % 2 === 0) await deposit(user, amount);
      else await withdraw(user, amount);
    }

    const main = await createMarket(1);
    const marketSurplus = 41n;
    await transfer(
      provider.connection,
      surplusUser.wallet,
      surplusUser.source,
      main.vaultKey,
      surplusUser.wallet,
      marketSurplus,
    );
    main.vault += marketSurplus;
    await assertAll('unsolicited market-vault surplus is not collateral');
    assert.equal(main.collateral.toString(), '0', 'unsolicited market surplus creates no liability');

    const seller = rng.pick(allUsers);
    await split(main, seller, 1_000n);
    await merge(main, seller, BigInt(rng.pick([100, 200, 300])));

    const completeUsers = allUsers.filter((user) => user !== seller).slice(0, 2);
    const complete0 = await createOrder(main, completeUsers[0], 10n, 'buy', 0, 4_000, 300n);
    const complete1 = await createOrder(main, completeUsers[1], 11n, 'buy', 1, 6_000, 300n);
    await completeSetFill(main, complete0, complete1, 100n);

    const duplicateSnapshot = main.fillSequence - 1n;
    await expectRejected(
      'duplicate fill sequence',
      () => program.methods.settleCompleteSet(bn(duplicateSnapshot), [4_000, 6_000], bn(100)).accounts({
        relayer: provider.wallet.publicKey,
        config: configPda,
        market: main.key,
        marketVault: main.vaultKey,
        collateralMint: COLLATERAL_MINT,
        tokenProgram: TOKEN_PROGRAM_ID,
      }).remainingAccounts([complete0, complete1].flatMap((order) => {
        const user = users.get(order.owner)!;
        return [
          findUserPda(user.wallet.publicKey, program.programId),
          findUserVaultPda(user.wallet.publicKey, program.programId),
          orderPda(order),
          findPositionPda(main.key, user.wallet.publicKey, program.programId),
        ].map((pubkey) => ({ pubkey, isWritable: true, isSigner: false }));
      })).rpc(),
      'InvalidFillSequence',
    );
    await cancelOrder(complete0);
    await cancelOrder(complete1);

    const buyer = completeUsers[0];
    const shareBuyer = await createOrder(main, buyer, 20n, 'buy', 0, 5_000, 200n);
    const shareSeller = await createOrder(main, seller, 21n, 'sell', 0, 5_000, 200n);
    await shareFill(main, shareBuyer, shareSeller, 100n);
    await cancelOrder(shareBuyer);
    await cancelOrder(shareSeller);

    const mergeNoSeller = completeUsers[1];
    await split(main, mergeNoSeller, 300n);
    const roundingYes = await createOrder(main, seller, 22n, 'sell', 0, 3_900, 101n);
    const roundingNo = await createOrder(main, mergeNoSeller, 23n, 'sell', 1, 6_000, 101n);
    await mergeFill(main, roundingYes, roundingNo, 101n);
    await expectRejected(
      'duplicate merge fill sequence',
      () => program.methods
        .settleMerge(bn(main.fillSequence - 1n), bn(101))
        .accounts(mergeAccounts(main, roundingYes, roundingNo))
        .rpc(),
      'InvalidFillSequence',
    );

    const nonCrossingYes = await createOrder(main, seller, 24n, 'sell', 0, 6_000, 100n);
    const nonCrossingNo = await createOrder(main, mergeNoSeller, 25n, 'sell', 1, 5_000, 100n);
    await expectRejected(
      'non-crossing merge orders',
      () => program.methods
        .settleMerge(bn(main.fillSequence), bn(100))
        .accounts(mergeAccounts(main, nonCrossingYes, nonCrossingNo))
        .rpc(),
      'InvalidOrder',
    );
    await cancelOrder(nonCrossingYes);
    await cancelOrder(nonCrossingNo);

    const insufficientYes = await createOrder(main, seller, 26n, 'sell', 0, 4_000, 100n);
    const insufficientNo = await createOrder(main, mergeNoSeller, 27n, 'sell', 1, 6_000, 100n);
    await expectRejected(
      'merge quantity exceeds locked shares',
      () => program.methods
        .settleMerge(bn(main.fillSequence), bn(200))
        .accounts(mergeAccounts(main, insufficientYes, insufficientNo))
        .rpc(),
      'InsufficientShares',
    );
    await cancelOrder(insufficientYes);
    await cancelOrder(insufficientNo);

    const terminalOrder = await createOrder(main, completeUsers[1], 30n, 'buy', 0, 5_000, 100n);
    const lockedYes = await createOrder(main, seller, 31n, 'sell', 0, 4_000, 100n);
    const lockedNo = await createOrder(main, mergeNoSeller, 32n, 'sell', 1, 6_000, 100n);
    await lock(main);
    await expectRejected(
      'locked market merge',
      () => program.methods
        .settleMerge(bn(main.fillSequence), bn(100))
        .accounts(mergeAccounts(main, lockedYes, lockedNo))
        .rpc(),
      'MarketNotOpen',
    );
    await cleanupOrder(terminalOrder);
    await cleanupOrder(lockedYes);
    await cleanupOrder(lockedNo);
    await voidMarket(main);
    for (const user of allUsers) await claimAndCleanup(main, user);

    const resolved = await createMarket(2);
    await split(resolved, buyer, 300n);
    await lock(resolved);
    await resolve(resolved, 0);
    await claimAndCleanup(resolved, buyer);

    const expired = await createMarket(3, 15);
    await split(expired, seller, 100n);
    await split(expired, mergeNoSeller, 100n);
    const expiredYes = await createOrder(expired, seller, 40n, 'sell', 0, 4_000, 100n);
    const expiredNo = await createOrder(expired, mergeNoSeller, 41n, 'sell', 1, 6_000, 100n);
    await new Promise((resolve) => setTimeout(resolve, 16_000));
    await expectRejected(
      'expired market merge',
      () => program.methods
        .settleMerge(bn(expired.fillSequence), bn(100))
        .accounts(mergeAccounts(expired, expiredYes, expiredNo))
        .rpc(),
      'DeadlinePassed',
    );
    await cleanupOrder(expiredYes);
    await cleanupOrder(expiredNo);

    assert.isAtLeast(actionLog.length, 40, `seed=${seed} action coverage`);
    assert.equal(main.openPositions, 0n, 'void cleanup completed');
    assert.equal(resolved.openPositions, 0n, 'resolved cleanup completed');
    assert.equal(
      (surplusUser.vault - surplusUser.available - surplusUser.reserved).toString(),
      userSurplus.toString(),
      'user surplus remains uncredited across collateral operations',
    );
  });
});
