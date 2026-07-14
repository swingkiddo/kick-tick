import { TxLineClient } from "../clients/txline-client";
import type { SoccerEvent } from "../domain/football/types";
import { MarketType } from "../domain/markets";
import type { StatProofNode } from "@swingkiddo/txodds-client";
import { createHash } from "crypto";

// ── Constants (mirrors kicktick/programs/kicktick/src/constants.rs) ──

export const PERIOD_TOTAL = 0;
export const PERIOD_PE = 6000;

const STATKEY_P1_GOALS = 1;
const STATKEY_P2_GOALS = 2;
const STATKEY_P1_YC = 3;
const STATKEY_P2_YC = 4;
const STATKEY_P1_RC = 5;
const STATKEY_P2_RC = 6;
const STATKEY_P1_CORNERS = 7;
const STATKEY_P2_CORNERS = 8;

// ── Exported types ──

export class ProofNotReadyError extends Error {
  readonly status: number;
  readonly body: string;
  readonly fixtureId: number;
  readonly seq: number;
  readonly statKey: number;

  constructor(
    message: string,
    opts: { status: number; body: string; fixtureId: number; seq: number; statKey: number },
  ) {
    super(message);
    this.name = "ProofNotReadyError";
    this.status = opts.status;
    this.body = opts.body;
    this.fixtureId = opts.fixtureId;
    this.seq = opts.seq;
    this.statKey = opts.statKey;
  }
}

function isNotReadyBody(body: string): boolean {
  const lower = body.toLowerCase();
  return (
    lower.includes("could not be found") ||
    lower.includes("processed scores record") ||
    lower.includes("not yet processed")
  );
}

function classifyUpstreamError(
  err: unknown,
  fixtureId: number,
  seq: number,
  statKey: number,
): never {
  const msg = err instanceof Error ? err.message : String(err);
  const m = msg.match(/TxODDS API (\d+) on [^:]+:\s*(.*)$/s);
  if (m) {
    const status = Number(m[1]);
    const body = m[2];
    if (status === 404 && isNotReadyBody(body)) {
      throw new ProofNotReadyError(
        `stat-validation not yet ready for fixture=${fixtureId} seq=${seq} statKey=${statKey}: ${body}`,
        { status, body, fixtureId, seq, statKey },
      );
    }
  }
  throw err instanceof Error ? err : new Error(msg);
}

export interface ProofNode {
  hash: number[];
  is_right_sibling: boolean;
}

interface FixtureSummary {
  fixture_id: number;
  update_stats: {
    update_count: number;
    min_timestamp: number;
    max_timestamp: number;
  };
  events_sub_tree_root: number[];
}

export interface StatTermData {
  stat_to_prove: { key: number; value: number; period: number };
  event_stat_root: number[];
  stat_proof: ProofNode[];
}

export interface ProofData {
  ts: number;
  fixtureSummary: FixtureSummary;
  fixtureProof: ProofNode[];
  mainTreeProof: ProofNode[];
  predicate: { threshold: number; comparison: string };
  statA: StatTermData;
  statB: StatTermData | null;
  op: string | null;
  upstreamPayloadDigest: string;
}

export interface CanonicalStatLeaf {
  statKey: number;
  period: number;
}

// ── Mapper helpers ──

function mapProofNodes(nodes: StatProofNode[]): ProofNode[] {
  return nodes.map((n) => ({
    hash: n.hash,
    is_right_sibling: n.isRightSibling,
  }));
}

function mapFixtureSummary(summary: {
  fixtureId: number;
  updateStats: {
    updateCount: number;
    minTimestamp: number;
    maxTimestamp: number;
  };
  eventStatsSubTreeRoot: number[];
}): FixtureSummary {
  return {
    fixture_id: summary.fixtureId,
    update_stats: {
      update_count: summary.updateStats.updateCount,
      min_timestamp: summary.updateStats.minTimestamp,
      max_timestamp: summary.updateStats.maxTimestamp,
    },
    events_sub_tree_root: summary.eventStatsSubTreeRoot,
  };
}

function payloadDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function assertHash(name: string, value: number[], digest: string): void {
  if (!Array.isArray(value) || value.length !== 32 || value.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
    throw new Error(`${name} is not a 32-byte hash (upstreamPayloadDigest=${digest})`);
  }
}

function assertProofNodes(name: string, nodes: StatProofNode[], digest: string): void {
  if (!Array.isArray(nodes)) {
    throw new Error(`${name} is missing (upstreamPayloadDigest=${digest})`);
  }
  nodes.forEach((node, index) => assertHash(`${name}[${index}].hash`, node.hash, digest));
}

function assertAuthenticatedLeaf(
  name: string,
  leaf: { key: number; value: number; period: number } | undefined,
  expected: CanonicalStatLeaf,
  digest: string,
): asserts leaf is { key: number; value: number; period: number } {
  if (!leaf) {
    throw new Error(`${name} is missing (upstreamPayloadDigest=${digest})`);
  }
  if (!Number.isInteger(leaf.key) || !Number.isInteger(leaf.value) || !Number.isInteger(leaf.period)) {
    throw new Error(`${name} contains malformed integer fields (upstreamPayloadDigest=${digest})`);
  }
  if (leaf.key !== expected.statKey || leaf.period !== expected.period) {
    throw new Error(
      `${name} does not match canonical key/period: returned=${leaf.key}/${leaf.period} expected=${expected.statKey}/${expected.period} (upstreamPayloadDigest=${digest})`,
    );
  }
}

// ── ProofGatherer ──

export class ProofGatherer {
  constructor(private client: TxLineClient) {}

  /**
   * Fetch both participant leaves in one stat-validation payload at the exact
   * selected SSE sequence. The authenticated leaf fields are never rebuilt.
   */
  async gatherProof(
    fixtureId: number,
    seq: number,
    expectedLeaves: readonly [CanonicalStatLeaf, CanonicalStatLeaf],
  ): Promise<ProofData> {
    const [firstExpected, secondExpected] = expectedLeaves;
    const result = await this.client
      .getStatValidation(fixtureId, seq, firstExpected.statKey, secondExpected.statKey)
      .catch((err: unknown) => classifyUpstreamError(err, fixtureId, seq, firstExpected.statKey));

    if (!result) {
      throw new Error(
        `StatValidation returned null for fixture=${fixtureId} seq=${seq} statKeys=${firstExpected.statKey},${secondExpected.statKey}`,
      );
    }

    const digest = payloadDigest(result);
    const firstLeaf = result.statToProve;
    const secondLeaf = result.statToProve2;
    assertAuthenticatedLeaf("statToProve", firstLeaf, firstExpected, digest);
    assertAuthenticatedLeaf("statToProve2", secondLeaf, secondExpected, digest);
    if (!result.statProof2) {
      throw new Error(`statProof2 is missing for the returned second leaf (upstreamPayloadDigest=${digest})`);
    }
    if (firstLeaf.key === secondLeaf.key) {
      throw new Error(`returned stat leaves are mutually inconsistent: duplicate key ${firstLeaf.key} (upstreamPayloadDigest=${digest})`);
    }
    if (result.summary.fixtureId !== fixtureId) {
      throw new Error(`proof fixture ${result.summary.fixtureId} does not match requested fixture ${fixtureId} (upstreamPayloadDigest=${digest})`);
    }
    if (result.summary.updateStats.minTimestamp > result.summary.updateStats.maxTimestamp) {
      throw new Error(`proof timestamp range is invalid (upstreamPayloadDigest=${digest})`);
    }
    assertHash("eventStatRoot", result.eventStatRoot, digest);
    assertHash("summary.eventStatsSubTreeRoot", result.summary.eventStatsSubTreeRoot, digest);
    assertProofNodes("statProof", result.statProof, digest);
    assertProofNodes("statProof2", result.statProof2, digest);
    assertProofNodes("subTreeProof", result.subTreeProof, digest);
    assertProofNodes("mainTreeProof", result.mainTreeProof, digest);

    const proofData: ProofData = {
      // TxOracle examples derive the daily root and invoke validate_stat with
      // the authenticated batch's minimum timestamp, not the caller's clock.
      ts: result.summary.updateStats.minTimestamp,
      fixtureSummary: mapFixtureSummary(result.summary),
      fixtureProof: mapProofNodes(result.subTreeProof),
      mainTreeProof: mapProofNodes(result.mainTreeProof),
      predicate: { threshold: 0, comparison: "GreaterThan" },
      statA: {
        stat_to_prove: firstLeaf,
        event_stat_root: result.eventStatRoot,
        stat_proof: mapProofNodes(result.statProof),
      },
      statB: null,
      op: null,
      upstreamPayloadDigest: digest,
    };

    proofData.statB = {
      stat_to_prove: secondLeaf,
      event_stat_root: result.eventStatRoot,
      stat_proof: mapProofNodes(result.statProof2),
    };

    return proofData;
  }

  getTriggerSeq(event: SoccerEvent): number {
    return event.metadata.txLineSequence;
  }

  /**
   * Get the two authenticated participant leaves for an oracle market.
   * Off-chain markets (PenaltyShot, VARCheck) return an empty mapping.
   */
  getStatKeysForMarket(
    marketType: MarketType,
  ): readonly [CanonicalStatLeaf, CanonicalStatLeaf] | readonly [] {
    switch (marketType) {
      case MarketType.NextGoalSide:
        return [
          { statKey: STATKEY_P1_GOALS, period: PERIOD_TOTAL },
          { statKey: STATKEY_P2_GOALS, period: PERIOD_TOTAL },
        ];
      case MarketType.GoalInWindow:
        return [
          { statKey: STATKEY_P1_GOALS, period: PERIOD_TOTAL },
          { statKey: STATKEY_P2_GOALS, period: PERIOD_TOTAL },
        ];
      case MarketType.NextCorner:
        return [
          { statKey: STATKEY_P1_CORNERS, period: PERIOD_TOTAL },
          { statKey: STATKEY_P2_CORNERS, period: PERIOD_TOTAL },
        ];
      case MarketType.CornerInWindow:
        return [
          { statKey: STATKEY_P1_CORNERS, period: PERIOD_TOTAL },
          { statKey: STATKEY_P2_CORNERS, period: PERIOD_TOTAL },
        ];
      case MarketType.NextYellowCard:
        return [
          { statKey: STATKEY_P1_YC, period: PERIOD_TOTAL },
          { statKey: STATKEY_P2_YC, period: PERIOD_TOTAL },
        ];
      case MarketType.YellowCardInWindow:
        return [
          { statKey: STATKEY_P1_YC, period: PERIOD_TOTAL },
          { statKey: STATKEY_P2_YC, period: PERIOD_TOTAL },
        ];
      case MarketType.RedCardInMatch:
        return [
          { statKey: STATKEY_P1_RC, period: PERIOD_TOTAL },
          { statKey: STATKEY_P2_RC, period: PERIOD_TOTAL },
        ];
      case MarketType.PenaltyShootoutShot:
        return [
          { statKey: PERIOD_PE + 1, period: PERIOD_PE },
          { statKey: PERIOD_PE + 2, period: PERIOD_PE },
        ];
      case MarketType.PenaltyShot:
        return [];
      case MarketType.VARCheck:
        return [];
    }
  }

  /**
   * Build predicate for comparing stat value at settlement.
   * Default comparison is GreaterThan (event happened / baseline exceeded).
   */
  buildPredicate(
    baselineValue: number,
    comparison: "GreaterThan" | "LessThan" | "EqualTo" = "GreaterThan",
  ): { threshold: number; comparison: string } {
    return { threshold: baselineValue, comparison };
  }
}
