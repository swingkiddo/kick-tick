import { EventEmitter } from "events";
import { PublicKey } from "@solana/web3.js";
import { AnchorClient, SettleProofArgs } from "../clients/anchor-client";
import { ProofGatherer, ProofData, ProofNotReadyError } from "./proof-gatherer";
import { MarketType } from "../domain/markets";
import { TriggerAction } from "../market/triggers";
import {
  ParticipantProofBlockedError,
  ProofSequenceUnavailableError,
  type ParticipantProofBlockReason,
  isParticipantProofBlockedError,
  isProofSequenceUnavailableError,
} from "./errors";

export interface CrankStatus {
  fixtureId: number;
  marketSeq: number;
  action: string;
  status: "pending" | "sent" | "confirmed" | "blocked" | "failed";
  txSig?: string;
  error?: string;
  timestamp: number;
}

export interface CrankOptions {
  maxRetries?: number;
  retryDelayMs?: number;
  confirmCommitment?: string;
  proofMaxAttempts?: number;
  proofBackoffMs?: number[];
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 1000;
const DEFAULT_PROOF_MAX_ATTEMPTS = 4;
const DEFAULT_PROOF_BACKOFF_MS = [0, 1000, 2000, 4000];

function outcomeToWinner(outcome: string): number {
  switch (outcome) {
    case "Home": return 0;
    case "Away": return 1;
    case "NoGoal": return 2;
    case "Yes": return 0;
    case "No": return 1;
    case "Cancelled": return 0;
    default: throw new Error(`unknown market outcome ${outcome}`);
  }
}

interface ParticipantDeltaValidation {
  fixtureId: number;
  market: string;
  marketSeq: number;
  settlementSeq: number;
  targetStatKey: number;
  statKeyA: number;
  statKeyB: number;
  baselineA: number;
  baselineB: number;
  valueA?: number;
  valueB?: number;
}

function validateParticipantDeltas(input: ParticipantDeltaValidation): void {
  const targetIsA = input.targetStatKey === input.statKeyA;
  const targetIsB = input.targetStatKey === input.statKeyB;
  const deltaA = input.valueA === undefined ? null : input.valueA - input.baselineA;
  const deltaB = input.valueB === undefined ? null : input.valueB - input.baselineB;
  const expectedDeltas = {
    [input.statKeyA]: targetIsA ? "positive" : "zero",
    [input.statKeyB]: targetIsB ? "positive" : "zero",
  };
  const actualDeltas = {
    [input.statKeyA]: deltaA,
    [input.statKeyB]: deltaB,
  };

  const block = (reason: ParticipantProofBlockReason, detail: string): never => {
    console.warn(JSON.stringify({
      event: "settlement_participant_validation",
      status: "blocked",
      reason,
      fixtureId: input.fixtureId,
      market: input.market,
      marketSeq: input.marketSeq,
      settlementSeq: input.settlementSeq,
      targetStatKey: input.targetStatKey,
      expectedDeltas,
      actualDeltas,
    }));
    throw new ParticipantProofBlockedError(reason, detail);
  };

  if (!targetIsA && !targetIsB) {
    block("missing", `target stat key ${input.targetStatKey} is not canonical for this market`);
  }
  if (deltaA === null || deltaB === null) {
    return block("missing", "proof payload is missing a canonical participant leaf");
  }
  if (!Number.isSafeInteger(deltaA) || !Number.isSafeInteger(deltaB) || deltaA < 0 || deltaB < 0) {
    block("contradictory", `proof leaves are inconsistent with market baselines: deltaA=${deltaA} deltaB=${deltaB}`);
  }

  const targetDelta = targetIsA ? deltaA : deltaB;
  const oppositeDelta = targetIsA ? deltaB : deltaA;
  if (targetDelta === 0 && oppositeDelta === 0) {
    block("zero", `proof contains no participant delta at the determining sequence`);
  }
  if (targetDelta === 0 && oppositeDelta > 0) {
    block("opposite_participant", `proof delta belongs to the participant opposite target stat key ${input.targetStatKey}`);
  }
  if (targetDelta > 0 && oppositeDelta > 0) {
    block("double", "proof contains deltas for both participants at the determining sequence");
  }
  if (targetDelta <= 0 || oppositeDelta !== 0) {
    block("contradictory", `proof deltas do not identify exactly one triggering participant`);
  }

  console.info(JSON.stringify({
    event: "settlement_participant_validation",
    status: "validated",
    fixtureId: input.fixtureId,
    market: input.market,
    marketSeq: input.marketSeq,
    settlementSeq: input.settlementSeq,
    targetStatKey: input.targetStatKey,
    expectedDeltas,
    actualDeltas,
  }));
}

export class Crank extends EventEmitter {
  private statuses = new Map<string, CrankStatus>();
  private maxRetries: number;
  private retryDelayMs: number;
  private proofMaxAttempts: number;
  private proofBackoffMs: number[];

  constructor(
    private anchorClient: AnchorClient,
    private proofGatherer: ProofGatherer,
    options?: CrankOptions,
  ) {
    super();
    this.maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryDelayMs = options?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.proofMaxAttempts = options?.proofMaxAttempts ?? DEFAULT_PROOF_MAX_ATTEMPTS;
    this.proofBackoffMs = options?.proofBackoffMs ?? DEFAULT_PROOF_BACKOFF_MS;
  }

  private statusKey(fixtureId: number, marketSeq: number): string {
    return `${fixtureId}:${marketSeq}`;
  }

  private emitStatus(
    fixtureId: number,
    marketSeq: number,
    action: string,
    status: CrankStatus["status"],
    txSig?: string,
    error?: string,
  ): void {
    const key = this.statusKey(fixtureId, marketSeq);
    const prev = this.statuses.get(key);
    const entry: CrankStatus = {
      fixtureId,
      marketSeq,
      action,
      status,
      txSig: txSig ?? prev?.txSig,
      error: error ?? prev?.error,
      timestamp: Date.now(),
    };
    this.statuses.set(key, entry);
    this.emit("status", entry);
  }

  /**
   * Execute one lifecycle transaction. Callers must observe rejection so that
   * durable lifecycle state is advanced only after Solana confirms the step.
   */
  async executeAction(action: TriggerAction): Promise<string> {
    const { fixtureId, marketSeq } = action;
    switch (action.type) {
      case "open_market":
        return this.executeOpenMarket(fixtureId, marketSeq, action);
      case "resolve_market_onchain":
        return this.executeSettleOnchain(fixtureId, marketSeq, action);
      case "resolve_market_offchain":
        return this.executeSettleOffchain(fixtureId, marketSeq, action);
      case "confirm_market":
        return this.executeConfirmMarket(fixtureId, marketSeq, action);
    }
  }

  async executeActions(actions: TriggerAction[]): Promise<string[]> {
    const signatures: string[] = [];
    for (const action of actions) {
      signatures.push(await this.executeAction(action));
    }
    return signatures;
  }

  getStatus(fixtureId: number, marketSeq: number): CrankStatus | undefined {
    return this.statuses.get(this.statusKey(fixtureId, marketSeq));
  }

  getPending(): CrankStatus[] {
    return Array.from(this.statuses.values()).filter(
      (s) => s.status === "pending" || s.status === "sent",
    );
  }

  private async executeWithRetry(fn: () => Promise<string>): Promise<string> {
    let lastError: Error;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt < this.maxRetries) {
          await new Promise((r) =>
            setTimeout(r, this.retryDelayMs * Math.pow(2, attempt)),
          );
        }
      }
    }
    throw lastError!;
  }

  private async gatherProofWithRetry(
    fixtureId: number,
    seq: number,
    expectedLeaves: Parameters<ProofGatherer["gatherProof"]>[2],
  ): Promise<ProofData> {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < this.proofMaxAttempts; attempt++) {
      const backoff = this.proofBackoffMs[attempt] ?? 0;
      if (backoff > 0) {
        await new Promise((r) => setTimeout(r, backoff));
      }
      try {
        return await this.proofGatherer.gatherProof(fixtureId, seq, expectedLeaves);
      } catch (err) {
        if (err instanceof ProofNotReadyError && attempt < this.proofMaxAttempts - 1) {
          lastError = err;
          continue;
        }
        throw err;
      }
    }
    throw lastError ?? new Error("gatherProofWithRetry exhausted without error");
  }

  private async executeOpenMarket(
    fixtureId: number,
    marketSeq: number,
    action: TriggerAction & { type: "open_market" },
  ): Promise<string> {
    this.emitStatus(fixtureId, marketSeq, "open_market", "pending");

    try {
      const txSig = await this.executeWithRetry(() =>
        this.anchorClient.initMarket(
          fixtureId,
          action.marketType,
          marketSeq,
          action.deadlineSeconds,
          action.params,
        ),
      );
      this.emitStatus(fixtureId, marketSeq, "open_market", "confirmed", txSig);
      return txSig;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emitStatus(fixtureId, marketSeq, "open_market", "failed", undefined, msg);
      this.emit("error", err instanceof Error ? err : new Error(String(err)), action);
      throw err;
    }
  }

  private async executeSettleOnchain(
    fixtureId: number,
    marketSeq: number,
    action: TriggerAction & { type: "resolve_market_onchain" },
  ): Promise<string> {
    const marketAddress = AnchorClient.deriveMarketPda(
      BigInt(fixtureId),
      AnchorClient.marketTypeIndex(action.marketType),
      BigInt(marketSeq),
      this.anchorClient.programId,
    )[0].toBase58();
    this.emitStatus(fixtureId, marketSeq, "settle_onchain", "pending");

    try {
      if (action.settlementSeq === null) {
        throw new ProofSequenceUnavailableError(
          `no proof-ready boundary sequence was observed for fixture=${fixtureId} market=${marketSeq}`,
        );
      }
      const keys = this.proofGatherer.getStatKeysForMarket(action.marketType);
      if (keys.length === 0) throw new Error(`market type ${action.marketType} has no on-chain proof mapping`);

      const marketParams = await this.anchorClient.getMarketParams(marketAddress);
      if (marketParams.period !== keys[0].period || keys[0].period !== keys[1].period) {
        throw new Error(
          `market period ${marketParams.period} is incompatible with canonical ${action.marketType} period ${keys[0].period}`,
        );
      }

      const firstProof = await this.gatherProofWithRetry(
        fixtureId,
        action.settlementSeq,
        keys,
      );
      const participantValues = firstProof.version === "v3"
        ? firstProof.leaves.map((leaf) => leaf.stat.value)
        : [firstProof.statA.stat_to_prove.value, firstProof.statB?.stat_to_prove.value];
      if (action.targetStatKey !== undefined) {
        validateParticipantDeltas({
          fixtureId,
          market: marketAddress,
          marketSeq,
          settlementSeq: action.settlementSeq,
          targetStatKey: action.targetStatKey,
          statKeyA: keys[0].statKey,
          statKeyB: keys[1].statKey,
          baselineA: marketParams.baselineA,
          baselineB: marketParams.baselineB,
          valueA: participantValues[0],
          valueB: participantValues[1],
        });
      } else if (participantValues.length !== 2 || participantValues[1] === undefined) {
        throw new Error(`proof payload is missing the canonical second participant leaf`);
      }

      const binaryMarket = ![
        MarketType.NextGoalSide,
        MarketType.NextCorner,
        MarketType.NextYellowCard,
        MarketType.PenaltyShootoutShot,
      ].includes(action.marketType);
      const predicateThreshold = binaryMarket
        ? marketParams.baselineA + marketParams.baselineB
        : marketParams.baselineA;
      if (!Number.isSafeInteger(predicateThreshold)) {
        throw new Error(`predicate threshold exceeds the safe integer range`);
      }

      const predicate = this.proofGatherer.buildPredicate(predicateThreshold);

      const common = {
        ts: firstProof.ts,
        fixtureSummary: {
          fixtureId: firstProof.fixtureSummary.fixture_id,
          updateStats: {
            updateCount: firstProof.fixtureSummary.update_stats.update_count,
            minTimestamp: firstProof.fixtureSummary.update_stats.min_timestamp,
            maxTimestamp: firstProof.fixtureSummary.update_stats.max_timestamp,
          },
          eventsSubTreeRoot: firstProof.fixtureSummary.events_sub_tree_root,
        },
        fixtureProof: firstProof.fixtureProof.map((n) => ({
          hash: n.hash,
          isRightSibling: n.is_right_sibling,
        })),
        mainTreeProof: firstProof.mainTreeProof.map((n) => ({
          hash: n.hash,
          isRightSibling: n.is_right_sibling,
        })),
      };
      const proofArgs: SettleProofArgs = firstProof.version === "v3"
        ? {
            version: "v3",
            ...common,
            eventStatRoot: firstProof.eventStatRoot,
            leaves: firstProof.leaves.map((leaf) => ({
              stat: leaf.stat,
              statProof: leaf.stat_proof.map((node) => ({
                hash: node.hash,
                isRightSibling: node.is_right_sibling,
              })),
            })),
            multiproofHashes: firstProof.multiproofHashes.map((node) => ({
              hash: node.hash,
              isRightSibling: node.is_right_sibling,
            })),
            leafIndices: firstProof.leafIndices,
          }
        : {
            version: "v2",
            ...common,
            predicate: {
              threshold: predicate.threshold,
              comparison: predicate.comparison as "GreaterThan" | "LessThan" | "EqualTo",
            },
            statA: {
              statToProve: firstProof.statA.stat_to_prove,
              eventStatRoot: firstProof.statA.event_stat_root,
              statProof: firstProof.statA.stat_proof.map((node) => ({
                hash: node.hash,
                isRightSibling: node.is_right_sibling,
              })),
            },
            statB: {
              statToProve: firstProof.statB!.stat_to_prove,
              eventStatRoot: firstProof.statB!.event_stat_root,
              statProof: firstProof.statB!.stat_proof.map((node) => ({
                hash: node.hash,
                isRightSibling: node.is_right_sibling,
              })),
            },
            op: binaryMarket ? "Add" : undefined,
          };

      console.info(JSON.stringify({
        event: "txline_stat_validation_proof",
        fixtureId,
        settlementSeq: action.settlementSeq,
        statKeys: keys.map((key) => key.statKey),
        period: keys[0].period,
        proofVersion: firstProof.version,
        upstreamPayloadDigest: firstProof.upstreamPayloadDigest,
      }));

      const txSig = await this.executeWithRetry(() =>
        this.anchorClient.resolveMarketWithProof(marketAddress, proofArgs),
      );

      this.emitStatus(fixtureId, marketSeq, "settle_onchain", "confirmed", txSig);
      return txSig;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emitStatus(
        fixtureId,
        marketSeq,
        "settle_onchain",
        isParticipantProofBlockedError(err) || isProofSequenceUnavailableError(err) || err instanceof ProofNotReadyError
          ? "blocked"
          : "failed",
        undefined,
        msg,
      );
      this.emit("error", err instanceof Error ? err : new Error(String(err)), action);
      throw err;
    }
  }

  private async executeSettleOffchain(
    fixtureId: number,
    marketSeq: number,
    action: TriggerAction & { type: "resolve_market_offchain" },
  ): Promise<string> {
    const marketAddress = AnchorClient.deriveMarketPda(
      BigInt(fixtureId),
      AnchorClient.marketTypeIndex(action.marketType),
      BigInt(marketSeq),
      this.anchorClient.programId,
    )[0].toBase58();
    this.emitStatus(fixtureId, marketSeq, "settle_offchain", "pending");

    try {
      const txSig = await this.executeWithRetry(() =>
        this.anchorClient.resolveMarketOffchain(
          marketAddress,
          outcomeToWinner(action.outcome),
        ),
      );

      this.emitStatus(fixtureId, marketSeq, "settle_offchain", "confirmed", txSig);
      return txSig;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emitStatus(fixtureId, marketSeq, "settle_offchain", "failed", undefined, msg);
      this.emit("error", err instanceof Error ? err : new Error(String(err)), action);
      throw err;
    }
  }

  private async executeConfirmMarket(
    fixtureId: number,
    marketSeq: number,
    action: TriggerAction & { type: "confirm_market" },
  ): Promise<string> {
    const marketAddress = AnchorClient.deriveMarketPda(
      BigInt(fixtureId),
      AnchorClient.marketTypeIndex(action.marketType),
      BigInt(marketSeq),
      this.anchorClient.programId,
    )[0].toBase58();
    this.emitStatus(fixtureId, marketSeq, "confirm_market", "pending");

    try {
      const txSig = await this.executeWithRetry(() =>
        this.anchorClient.confirmMarket(marketAddress),
      );

      this.emitStatus(fixtureId, marketSeq, "confirm_market", "confirmed", txSig);
      return txSig;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emitStatus(fixtureId, marketSeq, "confirm_market", "failed", undefined, msg);
      this.emit("error", err instanceof Error ? err : new Error(String(err)), action);
      throw err;
    }
  }
}
