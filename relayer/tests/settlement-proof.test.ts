import { expect } from "chai";
import { Keypair } from "@solana/web3.js";
import { MarketType } from "../src/domain/markets";
import { Crank } from "../src/settlement/crank";
import type { SettleProofArgs } from "../src/infrastructure/solana/type-mapper";

describe("Crank oracle settlement payload", () => {
  it("uses both exact authenticated leaves for a cumulative binary predicate", async () => {
    const statA = { key: 1, value: 3, period: 0 };
    const statB = { key: 2, value: 5, period: 0 };
    let submitted: SettleProofArgs | undefined;
    const anchor = {
      programId: Keypair.generate().publicKey,
      getMarketParams: async () => ({ period: 0, baselineA: 2, baselineB: 4 }),
      resolveMarketWithProof: async (_market: string, proof: SettleProofArgs) => {
        submitted = proof;
        return "signature";
      },
    };
    const gatherer = {
      getStatKeysForMarket: () => [
        { statKey: 1, period: 0 },
        { statKey: 2, period: 0 },
      ] as const,
      gatherProof: async () => ({
        ts: 1_720_000_000_000,
        fixtureSummary: {
          fixture_id: 42,
          update_stats: { update_count: 1, min_timestamp: 1_720_000_000_000, max_timestamp: 1_720_000_000_000 },
          events_sub_tree_root: [],
        },
        fixtureProof: [],
        mainTreeProof: [],
        predicate: { threshold: 0, comparison: "GreaterThan" },
        statA: { stat_to_prove: statA, event_stat_root: [], stat_proof: [] },
        statB: { stat_to_prove: statB, event_stat_root: [], stat_proof: [] },
        op: null,
        upstreamPayloadDigest: "a".repeat(64),
      }),
      buildPredicate: (threshold: number) => ({ threshold, comparison: "GreaterThan" }),
    };
    const crank = new Crank(anchor as any, gatherer as any, { maxRetries: 0 });

    await crank.executeAction({
      type: "resolve_market_onchain",
      fixtureId: 42,
      matchPda: "unused",
      marketSeq: 7,
      marketType: MarketType.GoalInWindow,
      settlementSeq: 99,
    });

    expect(submitted?.version).to.equal("v2");
    if (!submitted || submitted.version === "v3") throw new Error("expected V2 proof");
    expect(submitted.statA.statToProve).to.equal(statA);
    expect(submitted.statB?.statToProve).to.equal(statB);
    expect(submitted.predicate.threshold).to.equal(6);
    expect(submitted.op).to.equal("Add");
  });
});
