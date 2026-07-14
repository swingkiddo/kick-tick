import { PublicKey } from "@solana/web3.js";
import { ClobLifecycle } from "../clob/lifecycle";
import { ClobStore } from "../clob/store";
import type { MarketRecord } from "../domain/markets";
import type { MarketActionRecord } from "../clob/types";
import { FillSettlementQueue } from "../clob/settlement";
import { AnchorClient } from "../clients/anchor-client";
import { TriggerAction } from "./triggers";
import { ProofNotReadyError } from "../settlement/proof-gatherer";
import { isParticipantProofBlockedError, isProofSequenceUnavailableError } from "../settlement/errors";

export interface CrankActionRunner {
  executeAction(action: TriggerAction): Promise<string>;
}

export interface MarketStateReader {
  getMarketState(marketAddress: string): Promise<MarketRecord["state"]>;
}

export interface MarketActionExecutorOptions {
  onMarketChanged?: (market: string) => void;
  marketStateReader?: MarketStateReader;
}

/**
 * Serializes lifecycle operations per fixture and persists resolution intent
 * before a transaction is submitted. The chain transaction is the boundary for
 * every SQLite state transition.
 */
export class MarketActionExecutor {
  private readonly tails = new Map<number, Promise<void>>();
  private recoveryTail: Promise<void> = Promise.resolve();
  private recoveryRunning = false;

  constructor(
    private readonly store: ClobStore,
    private readonly lifecycle: ClobLifecycle,
    private readonly fillSettlement: Pick<FillSettlementQueue, "drain">,
    private readonly crank: CrankActionRunner,
    private readonly programId: PublicKey,
    private readonly options: MarketActionExecutorOptions = {},
  ) {}

  enqueue(actions: TriggerAction[]): Promise<void> {
    return Promise.all(actions.map((action) => this.enqueueOne(action))).then(() => undefined);
  }

  async drain(): Promise<void> {
    await Promise.all([...this.tails.values()].map((tail) => tail.catch(() => undefined)));
  }

  /** Restore durable work only when the authoritative account has not already advanced. */
  async recover(reader: MarketStateReader): Promise<void> {
    if (this.recoveryRunning) return;
    this.recoveryRunning = true;
    const previous = this.recoveryTail;
    const next = previous.catch(() => undefined).then(() => this.recoverNow(reader));
    this.recoveryTail = next;
    return next.finally(() => {
      this.recoveryRunning = false;
      if (this.recoveryTail === next) this.recoveryTail = Promise.resolve();
    });
  }

  private async recoverNow(reader: MarketStateReader): Promise<void> {
    for (const market of this.store.listMarkets()) {
      try {
        const state = await reader.getMarketState(market.market);
        this.lifecycle.reconcile(market.market, state);
      } catch (error) {
        console.warn(`market recovery skipped ${market.market}:`, error instanceof Error ? error.message : error);
      }
    }

    const actions = this.store.listMarketActions();
    for (const record of actions) {
      let chainState: MarketRecord["state"];
      try { chainState = await reader.getMarketState(record.market); }
      catch (error) {
        console.warn(`action recovery skipped ${record.id}:`, error instanceof Error ? error.message : error);
        continue;
      }
      const action = JSON.parse(record.payload_json) as TriggerAction;
      const completed = record.action_type === "CONFIRM"
        ? chainState === "RESOLVED"
        : record.action_type === "OPEN"
          ? chainState === "OPEN"
        : chainState === "RESOLVED_PENDING" || chainState === "RESOLVED" || chainState === "VOIDED";
      if (completed) {
        this.store.updateMarketAction(record.id, "CONFIRMED");
        if (record.action_type !== "CONFIRM" && record.action_type !== "OPEN" && chainState === "RESOLVED_PENDING") {
          await this.enqueue([{
            ...(action as Extract<TriggerAction, { type: "resolve_market_onchain" | "resolve_market_offchain" }>),
            type: "confirm_market",
          }]);
        }
        continue;
      }
      this.store.requeueMarketAction(record.id);
      await this.enqueueOne(action, reader);
    }
  }

  private enqueueOne(action: TriggerAction, reader = this.options.marketStateReader): Promise<void> {
    const previous = this.tails.get(action.fixtureId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.execute(action, reader));
    this.tails.set(action.fixtureId, next);
    return next.finally(() => {
      if (this.tails.get(action.fixtureId) === next) this.tails.delete(action.fixtureId);
    });
  }

  private marketAddress(action: TriggerAction): string {
    const typeIndex = AnchorClient.marketTypeIndex(action.marketType);
    if (typeIndex < 0) throw new Error(`unknown market type ${action.marketType}`);
    return AnchorClient.deriveMarketPda(BigInt(action.fixtureId), typeIndex, BigInt(action.marketSeq), this.programId)[0].toBase58();
  }

  private marketFor(action: TriggerAction): MarketRecord {
    const market = this.store.getMarket(this.marketAddress(action));
    if (!market) throw new Error(`market ${action.fixtureId}:${action.marketSeq} is not available in the CLOB`);
    return market;
  }

  private async execute(action: TriggerAction, reader?: MarketStateReader): Promise<void> {
    if (action.type === "open_market") return this.open(action);
    if (action.type === "confirm_market") return this.confirm(action);
    return this.resolve(action, reader);
  }

  private async open(action: Extract<TriggerAction, { type: "open_market" }>): Promise<void> {
    const market = this.marketAddress(action);
    const existing = this.store.getMarket(market);
    if (existing) return;

    this.lifecycle.open({
      market,
      fixture_id: String(action.fixtureId),
      market_type: action.marketType,
      market_seq: String(action.marketSeq),
      outcome_count: ["NextGoalSide", "NextCorner", "NextYellowCard", "PenaltyShootoutShot"].includes(action.marketType) ? 3 : 2,
      expires_at: Math.floor(Date.now() / 1000) + action.deadlineSeconds,
      state: "OPEN",
    });
    const actionId = `${market}:open_market`;
    this.store.insertMarketAction({ id: actionId, fixture_id: String(action.fixtureId), market, action_type: "OPEN", payload_json: JSON.stringify(action), status: "PENDING" });
    this.store.markMarketActionRunning(actionId);
    try {
      await this.crank.executeAction(action);
      this.store.updateMarketAction(actionId, "CONFIRMED");
    } catch (error) {
      this.store.updateMarketAction(actionId, "FAILED", error instanceof Error ? error.message : String(error));
      throw error;
    }
    this.changed(market);
  }

  private async resolve(
    action: Extract<TriggerAction, { type: "resolve_market_onchain" | "resolve_market_offchain" }>,
    reader?: MarketStateReader,
  ): Promise<void> {
    const market = this.marketFor(action);
    if (["RESOLVED_PENDING", "RESOLVED", "VOIDED"].includes(market.state)) return;

    this.lifecycle.beginLocking(market.market);
    this.changed(market.market);
    await this.fillSettlement.drain(market.market);
    await this.lifecycle.lockAndCleanup(market.market);
    const actionId = `${market.market}:${action.type}`;
    const persisted = this.persistAction(
      actionId,
      market,
      action,
      action.type === "resolve_market_onchain" ? "RESOLVE_ONCHAIN" : "RESOLVE_OFFCHAIN",
    );
    if (persisted.retry && reader) {
      const chainState = await reader.getMarketState(market.market);
      if (["RESOLVED_PENDING", "RESOLVED", "VOIDED"].includes(chainState)) {
        this.lifecycle.reconcile(market.market, chainState);
        this.store.updateMarketAction(actionId, "CONFIRMED");
        this.changed(market.market);
        return;
      }
      if (chainState !== "LOCKED") {
        throw new Error(`cannot retry ${actionId}: on-chain market is ${chainState}, expected LOCKED`);
      }
    }
    this.store.markMarketActionRunning(actionId);

    try {
      await this.crank.executeAction(persisted.action);
      this.lifecycle.markResolutionPending(market.market);
      this.store.updateMarketAction(actionId, "CONFIRMED");
      this.changed(market.market);
    } catch (error) {
      this.store.updateMarketAction(
        actionId,
        isParticipantProofBlockedError(error) || isProofSequenceUnavailableError(error) || error instanceof ProofNotReadyError
          ? "BLOCKED"
          : "FAILED",
        error instanceof Error ? error.message : String(error),
      );
      this.changed(market.market);
      throw error;
    }
  }

  private async confirm(action: Extract<TriggerAction, { type: "confirm_market" }>): Promise<void> {
    const market = this.marketFor(action);
    if (market.state === "RESOLVED") return;
    if (market.state !== "RESOLVED_PENDING") throw new Error(`cannot confirm market ${market.market} from ${market.state}`);

    const actionId = `${market.market}:confirm_market`;
    this.persistAction(actionId, market, action, "CONFIRM");
    this.store.markMarketActionRunning(actionId);

    try {
      await this.crank.executeAction(action);
      this.lifecycle.markResolved(market.market);
      this.store.updateMarketAction(actionId, "CONFIRMED");
      this.changed(market.market);
    } catch (error) {
      this.store.updateMarketAction(actionId, "FAILED", error instanceof Error ? error.message : String(error));
      this.changed(market.market);
      throw error;
    }
  }

  private changed(market: string): void {
    this.options.onMarketChanged?.(market);
  }

  private persistAction(
    id: string,
    market: MarketRecord,
    action: TriggerAction,
    actionType: "OPEN" | "RESOLVE_ONCHAIN" | "RESOLVE_OFFCHAIN" | "CONFIRM",
  ): { action: TriggerAction; retry: boolean } {
    const existing = this.store.getMarketAction(id);
    if (existing) {
      const durable = this.normalizeDurableAction(existing, JSON.parse(existing.payload_json) as TriggerAction);
      this.assertDurableActionContext(existing, durable, action, market);
      this.store.requeueMarketAction(id);
      return { action: durable, retry: true };
    }
    const settlementSequence = action.type === "resolve_market_onchain" && action.settlementSeq !== null
      ? action.settlementSeq
      : undefined;
    this.store.insertMarketAction({
      id,
      fixture_id: String(action.fixtureId),
      market: market.market,
      action_type: actionType,
      settlement_sequence: settlementSequence,
      payload_json: JSON.stringify(action),
      status: "PENDING",
    });
    return { action, retry: false };
  }

  private normalizeDurableAction(record: MarketActionRecord, durable: TriggerAction): TriggerAction {
    if (durable.type !== "resolve_market_onchain") return durable;

    const payloadSequence = durable.settlementSeq;
    const storedSequence = record.settlement_sequence ?? null;
    if (payloadSequence === null && storedSequence !== null) {
      return { ...durable, settlementSeq: storedSequence };
    }

    return durable;
  }

  private assertDurableActionContext(
    record: MarketActionRecord,
    durable: TriggerAction,
    requested: TriggerAction,
    market: MarketRecord,
  ): void {
    const identity = (action: TriggerAction) => ({
      type: action.type,
      fixtureId: action.fixtureId,
      matchPda: action.matchPda,
      marketSeq: action.marketSeq,
      marketType: action.marketType,
    });
    if (record.market !== market.market || record.fixture_id !== String(requested.fixtureId)) {
      throw new Error(`durable action ${record.id} does not belong to market ${market.market}`);
    }
    if (JSON.stringify(identity(durable)) !== JSON.stringify(identity(requested))) {
      throw new Error(`durable action context mismatch for ${record.id}`);
    }
    if (durable.type === "resolve_market_onchain") {
      const payloadSequence = durable.settlementSeq;
      const storedSequence = record.settlement_sequence ?? null;
      if (payloadSequence !== null && storedSequence !== null && payloadSequence !== storedSequence) {
        throw new Error(`durable settlement sequence mismatch for ${record.id}`);
      }
    }
  }
}
