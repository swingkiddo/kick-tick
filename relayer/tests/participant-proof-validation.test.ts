import { expect } from "chai";
import { Keypair } from "@solana/web3.js";
import { MarketType } from "../src/domain/markets";
import { Crank, type CrankStatus } from "../src/settlement/crank";
import {
  ParticipantProofBlockedError,
  type ParticipantProofBlockReason,
} from "../src/settlement/errors";

const baseline: [number, number] = [2, 4];

function proof(values: [number, number | undefined]) {
  const statB = values[1] === undefined
    ? undefined
    : { stat_to_prove: { key: 2, value: values[1], period: 0 }, event_stat_root: [], stat_proof: [] };
  return {
    ts: 1_720_000_000_000,
    fixtureSummary: {
      fixture_id: 42,
      update_stats: { update_count: 99, min_timestamp: 1_720_000_000_000, max_timestamp: 1_720_000_000_000 },
      events_sub_tree_root: [],
    },
    fixtureProof: [],
    mainTreeProof: [],
    predicate: { threshold: 0, comparison: "GreaterThan" },
    statA: { stat_to_prove: { key: 1, value: values[0], period: 0 }, event_stat_root: [], stat_proof: [] },
    statB,
    op: null,
    upstreamPayloadDigest: "a".repeat(64),
  };
}

function setup(values: [number, number | undefined]) {
  const submissions: unknown[] = [];
  const statuses: CrankStatus[] = [];
  const anchor = {
    programId: Keypair.generate().publicKey,
    getMarketParams: async () => ({ period: 0, baselineA: baseline[0], baselineB: baseline[1] }),
    resolveMarketWithProof: async (_market: string, payload: unknown) => {
      submissions.push(payload);
      return "signature";
    },
  };
  const gatherer = {
    getStatKeysForMarket: () => [
      { statKey: 1, period: 0 },
      { statKey: 2, period: 0 },
    ] as const,
    gatherProof: async () => proof(values),
    buildPredicate: (threshold: number) => ({ threshold, comparison: "GreaterThan" }),
  };
  const crank = new Crank(anchor as any, gatherer as any, { maxRetries: 0 });
  crank.on("status", (status: CrankStatus) => statuses.push(status));
  crank.on("error", () => undefined);
  return { crank, submissions, statuses };
}

const action = {
  type: "resolve_market_onchain" as const,
  fixtureId: 42,
  matchPda: "unused",
  marketSeq: 7,
  marketType: MarketType.NextGoalSide,
  settlementSeq: 99,
  targetStatKey: 1,
};

describe("trigger participant proof validation", () => {
  it("submits resolution only for the single delta matching targetStatKey", async () => {
    const { crank, submissions, statuses } = setup([3, 4]);
    const logs: string[] = [];
    const originalInfo = console.info;
    console.info = (message?: unknown) => logs.push(String(message));
    try {
      await crank.executeAction(action);
    } finally {
      console.info = originalInfo;
    }

    expect(submissions).to.have.length(1);
    expect(statuses.at(-1)?.status).to.equal("confirmed");
    const entry = JSON.parse(logs.find((line) => line.includes("settlement_participant_validation")) ?? "null");
    expect(entry).to.include({
      event: "settlement_participant_validation",
      status: "validated",
      fixtureId: 42,
      marketSeq: 7,
      settlementSeq: 99,
      targetStatKey: 1,
    });
    expect(entry.market).to.be.a("string").and.not.empty;
    expect(entry.expectedDeltas).to.deep.equal({ 1: "positive", 2: "zero" });
    expect(entry.actualDeltas).to.deep.equal({ 1: 1, 2: 0 });
    expect(entry).not.to.have.property("upstreamPayloadDigest");
  });

  const blockedCases: Array<{
    name: string;
    values: [number, number | undefined];
    reason: ParticipantProofBlockReason;
    deltas: Record<string, number | null>;
  }> = [
    { name: "missing", values: [3, undefined], reason: "missing", deltas: { 1: 1, 2: null } },
    { name: "zero", values: [2, 4], reason: "zero", deltas: { 1: 0, 2: 0 } },
    { name: "double", values: [3, 5], reason: "double", deltas: { 1: 1, 2: 1 } },
    { name: "opposite participant", values: [2, 5], reason: "opposite_participant", deltas: { 1: 0, 2: 1 } },
  ];

  for (const testCase of blockedCases) {
    it(`blocks ${testCase.name} deltas before transaction submission`, async () => {
      const { crank, submissions, statuses } = setup(testCase.values);
      const logs: string[] = [];
      const originalWarn = console.warn;
      console.warn = (message?: unknown) => logs.push(String(message));
      let caught: unknown;
      try {
        await crank.executeAction(action);
      } catch (error) {
        caught = error;
      } finally {
        console.warn = originalWarn;
      }

      expect(caught).to.be.instanceOf(ParticipantProofBlockedError);
      expect((caught as ParticipantProofBlockedError).reason).to.equal(testCase.reason);
      expect(submissions).to.deep.equal([]);
      expect(statuses.at(-1)?.status).to.equal("blocked");
      const entry = JSON.parse(logs.find((line) => line.includes("settlement_participant_validation")) ?? "null");
      expect(entry).to.include({
        status: "blocked",
        reason: testCase.reason,
        fixtureId: 42,
        marketSeq: 7,
        settlementSeq: 99,
      });
      expect(entry.expectedDeltas).to.deep.equal({ 1: "positive", 2: "zero" });
      expect(entry.actualDeltas).to.deep.equal(testCase.deltas);
      expect(entry).not.to.have.property("upstreamPayloadDigest");
    });
  }
});
