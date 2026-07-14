import { readFileSync } from "fs";
import { join } from "path";
import { expect } from "chai";
import { Keypair } from "@solana/web3.js";
import { ClobLifecycle } from "../src/clob/lifecycle";
import { ClobStore } from "../src/clob/store";
import { MarketActionExecutor } from "../src/market/action-executor";
import { MarketType, type MarketCommand, type ResolvedMarketOutcome } from "../src/domain/markets";
import {
  GoalType,
  SoccerAction,
  StatusId,
  VarType,
  type MatchState,
  type SoccerEvent,
} from "../src/domain/football/types";
import { MarketTrigger } from "../src/market/triggers";
import { Crank } from "../src/settlement/crank";
import type { ProofData } from "../src/settlement/proof-gatherer";
import type { SettleProofArgs } from "../src/infrastructure/solana/type-mapper";

interface MatrixCase {
  name: string;
  baseline: [number, number];
  sequence: number;
  values: [number, number];
  participant?: 1 | 2;
  expectedOutcome: ResolvedMarketOutcome;
}

interface RegressionFixture {
  fixtureId: number;
  matrix: MatrixCase[];
  exactSequence: {
    baseline: [number, number];
    sequenceN: number;
    sequenceNPlusOne: number;
    records: Record<string, [number, number]>;
    participant: 1 | 2;
    expectedOutcome: ResolvedMarketOutcome;
  };
  postGoalPolicy: {
    marketSequence: number;
    goalSequence: number;
    scoreAdjustmentSequence: number;
    varSequence: number;
  };
}

const fixture = JSON.parse(
  readFileSync(join(__dirname, "fixtures", "next-goal-side-regression.json"), "utf8"),
) as RegressionFixture;

const OUTCOMES: ResolvedMarketOutcome[] = ["Home", "Away", "NoGoal"];

function proof(values: [number, number], sequence: number): ProofData {
  const root = Array(32).fill(sequence % 256);
  return {
    ts: 1_720_000_000_000 + sequence,
    fixtureSummary: {
      fixture_id: fixture.fixtureId,
      update_stats: {
        update_count: sequence,
        min_timestamp: 1_720_000_000_000 + sequence,
        max_timestamp: 1_720_000_000_000 + sequence,
      },
      events_sub_tree_root: root,
    },
    fixtureProof: [],
    mainTreeProof: [],
    predicate: { threshold: 0, comparison: "GreaterThan" },
    statA: {
      stat_to_prove: { key: 1, value: values[0], period: 0 },
      event_stat_root: root,
      stat_proof: [],
    },
    statB: {
      stat_to_prove: { key: 2, value: values[1], period: 0 },
      event_stat_root: root,
      stat_proof: [],
    },
    op: null,
    upstreamPayloadDigest: sequence.toString(16).padStart(64, "0"),
  };
}

function winnerFromTernaryProof(
  submitted: SettleProofArgs,
  baseline: [number, number],
): number {
  if (submitted.version === "v3") throw new Error("legacy regression expects V2 proof");
  const participant1 = submitted.statA.statToProve.value > baseline[0];
  const participant2 = (submitted.statB?.statToProve.value ?? baseline[1]) > baseline[1];
  if (participant1 && participant2) throw new Error("contradictory participant deltas");
  if (participant1) return 0;
  if (participant2) return 1;
  return 2;
}

async function settleCase(
  testCase: Pick<MatrixCase, "baseline" | "sequence" | "participant" | "expectedOutcome">,
  records: Record<string, [number, number]>,
): Promise<{ requests: number[]; winners: number[]; submissions: SettleProofArgs[] }> {
  const requests: number[] = [];
  const winners: number[] = [];
  const submissions: SettleProofArgs[] = [];
  const anchor = {
    programId: Keypair.generate().publicKey,
    getMarketParams: async () => ({
      period: 0,
      baselineA: testCase.baseline[0],
      baselineB: testCase.baseline[1],
    }),
    resolveMarketWithProof: async (_market: string, submitted: SettleProofArgs) => {
      submissions.push(submitted);
      winners.push(winnerFromTernaryProof(submitted, testCase.baseline));
      return "signature";
    },
  };
  const gatherer = {
    getStatKeysForMarket: () => [
      { statKey: 1, period: 0 },
      { statKey: 2, period: 0 },
    ] as const,
    gatherProof: async (_fixtureId: number, sequence: number) => {
      requests.push(sequence);
      const values = records[String(sequence)];
      if (!values) throw new Error(`unexpected proof sequence ${sequence}`);
      return proof(values, sequence);
    },
    buildPredicate: (threshold: number) => ({ threshold, comparison: "GreaterThan" }),
  };
  const crank = new Crank(anchor as any, gatherer as any, { maxRetries: 0 });
  crank.on("error", () => undefined);

  await crank.executeAction({
    type: "resolve_market_onchain",
    fixtureId: fixture.fixtureId,
    matchPda: "unused",
    marketSeq: 1,
    marketType: MarketType.NextGoalSide,
    settlementSeq: testCase.sequence,
    targetStatKey: testCase.participant,
  });

  expect(OUTCOMES[winners[0]]).to.equal(testCase.expectedOutcome);
  return { requests, winners, submissions };
}

function eventMetadata(sequence: number) {
  return {
    fixtureId: fixture.fixtureId,
    txLineSequence: sequence,
    occurredAt: 1_720_000_000_000 + sequence,
    gameState: "H2",
    sourceMessageId: `fixture-${fixture.fixtureId}-sequence-${sequence}`,
  };
}

describe("NextGoalSide exact-sequence regression matrix", () => {
  for (const testCase of fixture.matrix) {
    it(`resolves ${testCase.name} as ${testCase.expectedOutcome}`, async () => {
      const result = await settleCase(testCase, { [testCase.sequence]: testCase.values });

      expect(result.requests).to.deep.equal([testCase.sequence]);
      expect(result.submissions).to.have.length(1);
      const submitted = result.submissions[0];
      if (submitted.version === "v3") throw new Error("legacy regression expects V2 proof");
      expect(submitted.predicate.threshold).to.equal(testCase.baseline[0]);
      expect(submitted.statA.statToProve.value).to.equal(testCase.values[0]);
      expect(submitted.statB?.statToProve.value).to.equal(testCase.values[1]);
      expect(submitted.op).to.equal(undefined);
    });
  }

  it("resolves participant 1 from N without observing the opposing goal at N+1", async () => {
    const race = fixture.exactSequence;
    const result = await settleCase({
      baseline: race.baseline,
      sequence: race.sequenceN,
      participant: race.participant,
      expectedOutcome: race.expectedOutcome,
    }, race.records);

    expect(result.requests).to.deep.equal([race.sequenceN]);
    expect(result.requests).not.to.include(race.sequenceNPlusOne);
    expect(result.winners).to.deep.equal([0]);
  });

  it("submits a replayed sequence N only once for the same durable market", async () => {
    const store = new ClobStore(":memory:");
    const programId = Keypair.generate().publicKey;
    const calls: MarketCommand[] = [];
    const executor = new MarketActionExecutor(
      store,
      new ClobLifecycle(store, { lock: async () => undefined }),
      { drain: async () => undefined },
      { executeAction: async (action) => { calls.push(action); return "signature"; } },
      programId,
    );
    const open: MarketCommand = {
      type: "open_market",
      fixtureId: fixture.fixtureId,
      matchPda: "match",
      marketSeq: fixture.postGoalPolicy.marketSequence,
      marketType: MarketType.NextGoalSide,
      lockSeconds: 30,
      deadlineSeconds: 90,
      params: { participant: 0, period: 0, baselineA: 2, baselineB: 1 },
    };
    const replay: MarketCommand = {
      type: "resolve_market_onchain",
      fixtureId: fixture.fixtureId,
      matchPda: "match",
      marketSeq: fixture.postGoalPolicy.marketSequence,
      marketType: MarketType.NextGoalSide,
      settlementSeq: fixture.exactSequence.sequenceN,
      targetStatKey: 1,
    };

    try {
      await executor.enqueue([open]);
      calls.length = 0;
      await executor.enqueue([replay, replay]);

      expect(calls).to.deep.equal([replay]);
      const persisted = store.listMarketActions(["CONFIRMED"])
        .find((record) => record.action_type === "RESOLVE_ONCHAIN");
      expect(JSON.parse(persisted?.payload_json ?? "null")).to.deep.equal(replay);
    } finally {
      store.close();
    }
  });

  it("keeps the selected goal sequence after later ScoreAdjustment and VAR events", () => {
    const policy = fixture.postGoalPolicy;
    const trigger = new MarketTrigger();
    const emitted: MarketCommand[] = [];
    const matchPda = Keypair.generate().publicKey;
    const state: MatchState = {
      fixtureId: fixture.fixtureId,
      matchPda,
      matchPdaBump: 1,
      status: StatusId.SecondHalf,
      currentPeriod: "H2",
      homeScore: 3,
      awayScore: 1,
      matchClockMs: 60_000,
      lastEventAt: Date.now(),
      marketCounter: 0,
      participants: { home: "participant-1", away: "participant-2" },
      stats: { 1: 3, 2: 1 },
    };
    trigger.on("actions", (actions: MarketCommand[]) => emitted.push(...actions));
    trigger.registerSyntheticMarket(
      fixture.fixtureId,
      policy.marketSequence,
      MarketType.NextGoalSide,
      Date.now() + 90_000,
    );

    const goal: SoccerEvent = {
      action: SoccerAction.Goal,
      participant: 1,
      goalType: GoalType.Shot,
      metadata: eventMetadata(policy.goalSequence),
    };
    const adjustment: SoccerEvent = {
      action: SoccerAction.ScoreAdjustment,
      participant: 1,
      score: {
        Participant1: { Total: { Goals: 2 } },
        Participant2: { Total: { Goals: 1 } },
      },
      metadata: eventMetadata(policy.scoreAdjustmentSequence),
    };
    const varEvent: SoccerEvent = {
      action: SoccerAction.Var,
      participant: 1,
      varType: VarType.Goal,
      metadata: eventMetadata(policy.varSequence),
    };

    trigger.processEvent(goal, fixture.fixtureId, state);
    trigger.processEvent(adjustment, fixture.fixtureId, state);
    trigger.processEvent(varEvent, fixture.fixtureId, state);

    const resolutions = emitted.filter(
      (action): action is Extract<MarketCommand, { type: "resolve_market_onchain" }> =>
        action.type === "resolve_market_onchain" && action.marketSeq === policy.marketSequence,
    );
    expect(resolutions).to.have.length(1);
    expect(resolutions[0]).to.include({
      settlementSeq: policy.goalSequence,
      targetStatKey: 1,
    });
    expect(emitted.filter((action) => action.type === "resolve_market_offchain")).to.deep.equal([]);
  });
});
