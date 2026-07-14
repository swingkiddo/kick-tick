import { TxLineClient } from "../clients/txline-client";
import type { StatValidationV3Result } from "../clients/txline-client";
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

export interface ProofDataV2 {
  version?: "v2";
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

export interface V3StatLeaf {
  stat: { key: number; value: number; period: number };
  stat_proof: ProofNode[];
}

export interface ProofDataV3 {
  version: "v3";
  ts: number;
  fixtureSummary: FixtureSummary;
  fixtureProof: ProofNode[];
  mainTreeProof: ProofNode[];
  eventStatRoot: number[];
  leaves: V3StatLeaf[];
  multiproofHashes: ProofNode[];
  leafIndices: number[];
  upstreamPayloadDigest: string;
}

export type ProofData = ProofDataV2 | ProofDataV3;
export type OracleProofVersion = "v2" | "v3";

export interface SettlementProofStore {
  getSettlementProof(fixtureId: number, settlementSequence: number, statKeys: readonly number[]):
    | { payload_digest: string; payload_json: string }
    | undefined;
  persistSettlementProof(record: {
    fixture_id: string;
    settlement_sequence: number;
    proof_version: "v3";
    stat_keys: string;
    payload_digest: string;
    payload_json: string;
  }): { payload_digest: string; payload_json: string };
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

function sha256(...chunks: Buffer[]): Buffer {
  const hash = createHash("sha256");
  for (const chunk of chunks) hash.update(chunk);
  return hash.digest();
}

function i32(value: number): Buffer {
  const encoded = Buffer.alloc(4);
  encoded.writeInt32LE(value);
  return encoded;
}

function u32(value: number): Buffer {
  const encoded = Buffer.alloc(4);
  encoded.writeUInt32LE(value);
  return encoded;
}

function hashStat(stat: { key: number; value: number; period: number }): Buffer {
  return sha256(u32(stat.key), i32(stat.value), i32(stat.period));
}

function applyProof(leaf: Buffer, proof: StatProofNode[]): Buffer {
  return proof.reduce((current, node) => {
    const sibling = Buffer.from(node.hash);
    return node.isRightSibling ? sha256(current, sibling) : sha256(sibling, current);
  }, leaf);
}

function assertProofRoot(
  name: string,
  stat: { key: number; value: number; period: number },
  proof: StatProofNode[],
  expectedRoot: number[],
  digest: string,
): void {
  const actualRoot = applyProof(hashStat(stat), proof);
  if (!actualRoot.equals(Buffer.from(expectedRoot))) {
    throw new Error(`${name} does not authenticate the returned leaf (upstreamPayloadDigest=${digest})`);
  }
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

function assertIntegerRange(name: string, value: number, min: number, max: number, digest: string): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} is outside the IDL integer range (upstreamPayloadDigest=${digest})`);
  }
}

function assertV3Payload(
  result: StatValidationV3Result,
  fixtureId: number,
  expectedLeaves: readonly [CanonicalStatLeaf, CanonicalStatLeaf],
  digest: string,
): void {
  if (!result || !result.summary || !result.multiproof) {
    throw new Error(`V3 proof payload is incomplete (upstreamPayloadDigest=${digest})`);
  }
  if (result.summary.fixtureId !== fixtureId) {
    throw new Error(`proof fixture ${result.summary.fixtureId} does not match requested fixture ${fixtureId} (upstreamPayloadDigest=${digest})`);
  }
  assertIntegerRange("summary.fixtureId", result.summary.fixtureId, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, digest);
  assertIntegerRange("summary.updateStats.updateCount", result.summary.updateStats.updateCount, -0x80000000, 0x7fffffff, digest);
  for (const field of ["minTimestamp", "maxTimestamp"] as const) {
    assertIntegerRange(`summary.updateStats.${field}`, result.summary.updateStats[field], Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, digest);
  }
  if (result.summary.updateStats.minTimestamp > result.summary.updateStats.maxTimestamp) {
    throw new Error(`proof timestamp range is invalid (upstreamPayloadDigest=${digest})`);
  }
  assertHash("eventStatRoot", result.eventStatRoot, digest);
  assertHash("summary.eventStatsSubTreeRoot", result.summary.eventStatsSubTreeRoot, digest);
  assertProofNodes("subTreeProof", result.subTreeProof, digest);
  assertProofNodes("mainTreeProof", result.mainTreeProof, digest);
  assertProofNodes("multiproof.hashes", result.multiproof.hashes, digest);

  if (!Array.isArray(result.statsToProve) || result.statsToProve.length !== expectedLeaves.length) {
    throw new Error(`V3 leaves length does not match requested stat keys (upstreamPayloadDigest=${digest})`);
  }
  if (!Array.isArray(result.multiproof.indices) || result.multiproof.indices.length !== result.statsToProve.length) {
    throw new Error(`V3 leaf_indices length does not match leaves (upstreamPayloadDigest=${digest})`);
  }
  result.statsToProve.forEach((leaf, index) => {
    assertAuthenticatedLeaf(`statsToProve[${index}].stat`, leaf?.stat, expectedLeaves[index], digest);
    assertIntegerRange(`statsToProve[${index}].stat.key`, leaf.stat.key, 0, 0xffffffff, digest);
    assertIntegerRange(`statsToProve[${index}].stat.value`, leaf.stat.value, -0x80000000, 0x7fffffff, digest);
    assertIntegerRange(`statsToProve[${index}].stat.period`, leaf.stat.period, -0x80000000, 0x7fffffff, digest);
    assertProofNodes(`statsToProve[${index}].statProof`, leaf.statProof, digest);
    assertProofRoot(`statsToProve[${index}].statProof`, leaf.stat, leaf.statProof, result.eventStatRoot, digest);
    assertIntegerRange(`multiproof.indices[${index}]`, result.multiproof.indices[index], 0, 0xffffffff, digest);
    if (index > 0 && result.multiproof.indices[index - 1] >= result.multiproof.indices[index]) {
      throw new Error(`V3 leaf_indices must be strictly increasing (upstreamPayloadDigest=${digest})`);
    }
  });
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
  constructor(
    private client: TxLineClient,
    private readonly proofVersion: OracleProofVersion = "v2",
    private readonly proofStore?: SettlementProofStore,
  ) {}

  /**
   * Fetch both participant leaves in one stat-validation payload at the exact
   * selected SSE sequence. The authenticated leaf fields are never rebuilt.
   */
  async gatherProof(
    fixtureId: number,
    seq: number,
    expectedLeaves: readonly [CanonicalStatLeaf, CanonicalStatLeaf],
  ): Promise<ProofData> {
    if (this.proofVersion === "v3") {
      return this.gatherProofV3(fixtureId, seq, expectedLeaves);
    }
    return this.gatherProofV2(fixtureId, seq, expectedLeaves);
  }

  private async gatherProofV2(
    fixtureId: number,
    seq: number,
    expectedLeaves: readonly [CanonicalStatLeaf, CanonicalStatLeaf],
  ): Promise<ProofDataV2> {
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
    assertProofRoot("statToProve.statProof", firstLeaf, result.statProof, result.eventStatRoot, digest);
    assertProofRoot("statToProve2.statProof2", secondLeaf, result.statProof2, result.eventStatRoot, digest);
    if (!applyProof(Buffer.from(result.eventStatRoot), result.subTreeProof).equals(Buffer.from(result.summary.eventStatsSubTreeRoot))) {
      throw new Error(`subTreeProof does not authenticate the returned event root (upstreamPayloadDigest=${digest})`);
    }

    const proofData: ProofData = {
      version: "v2",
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

  private async gatherProofV3(
    fixtureId: number,
    seq: number,
    expectedLeaves: readonly [CanonicalStatLeaf, CanonicalStatLeaf],
  ): Promise<ProofDataV3> {
    const statKeys = expectedLeaves.map((leaf) => leaf.statKey);
    const stored = this.proofStore?.getSettlementProof(fixtureId, seq, statKeys);
    let result: StatValidationV3Result;
    let serialized: string;
    let digest: string;

    if (stored) {
      serialized = stored.payload_json;
      digest = payloadDigest(JSON.parse(serialized));
      if (digest !== stored.payload_digest) {
        throw new Error(`stored V3 proof digest mismatch for fixture=${fixtureId} seq=${seq}`);
      }
      result = JSON.parse(serialized) as StatValidationV3Result;
    } else {
      result = await this.client
        .getStatValidationV3(fixtureId, seq, statKeys)
        .catch((err: unknown) => classifyUpstreamError(err, fixtureId, seq, statKeys[0]));
      serialized = JSON.stringify(result);
      digest = payloadDigest(result);
    }

    assertV3Payload(result, fixtureId, expectedLeaves, digest);
    if (!stored && this.proofStore) {
      this.proofStore.persistSettlementProof({
        fixture_id: String(fixtureId),
        settlement_sequence: seq,
        proof_version: "v3",
        stat_keys: statKeys.join(","),
        payload_digest: digest,
        payload_json: serialized,
      });
    }

    return {
      version: "v3",
      ts: result.summary.updateStats.minTimestamp,
      fixtureSummary: mapFixtureSummary(result.summary),
      fixtureProof: mapProofNodes(result.subTreeProof),
      mainTreeProof: mapProofNodes(result.mainTreeProof),
      eventStatRoot: result.eventStatRoot,
      leaves: result.statsToProve.map((leaf) => ({
        stat: leaf.stat,
        stat_proof: mapProofNodes(leaf.statProof),
      })),
      multiproofHashes: mapProofNodes(result.multiproof.hashes),
      leafIndices: result.multiproof.indices,
      upstreamPayloadDigest: digest,
    };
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
