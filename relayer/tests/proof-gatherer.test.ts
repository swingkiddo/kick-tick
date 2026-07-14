import { expect } from "chai";
import { MarketType } from "../src/domain/markets";
import { ProofGatherer } from "../src/settlement/proof-gatherer";

const hash = (value: number): number[] => Array(32).fill(value);
const node = (value: number) => ({ hash: hash(value), isRightSibling: false });

function validationPayload() {
  return {
    ts: 1_720_000_001_000,
    statToProve: { key: 1, value: 3, period: 0 },
    statToProve2: { key: 2, value: 4, period: 0 },
    eventStatRoot: hash(1),
    summary: {
      fixtureId: 42,
      updateStats: {
        updateCount: 2,
        minTimestamp: 1_720_000_000_000,
        maxTimestamp: 1_720_000_005_000,
      },
      eventStatsSubTreeRoot: hash(2),
    },
    statProof: [node(3)],
    statProof2: [node(4)],
    subTreeProof: [node(5)],
    mainTreeProof: [node(6)],
  };
}

describe("ProofGatherer authenticated stat leaves", () => {
  it("requests both canonical leaves and forwards the returned leaf objects unchanged", async () => {
    const payload = validationPayload();
    let requested: unknown[] = [];
    const gatherer = new ProofGatherer({
      getStatValidation: async (...args: unknown[]) => {
        requested = args;
        return payload;
      },
    } as any);

    const model = gatherer.getStatKeysForMarket(MarketType.GoalInWindow);
    if (model.length === 0) throw new Error("missing model");
    const proof = await gatherer.gatherProof(42, 9, model);

    expect(requested).to.deep.equal([42, 9, 1, 2]);
    expect(proof.statA.stat_to_prove).to.equal(payload.statToProve);
    expect(proof.statB?.stat_to_prove).to.equal(payload.statToProve2);
    expect(proof.ts).to.equal(payload.summary.updateStats.minTimestamp);
    expect(proof.upstreamPayloadDigest).to.match(/^[a-f0-9]{64}$/);
  });

  for (const mutation of [
    { name: "unexpected key", apply: (payload: ReturnType<typeof validationPayload>) => { payload.statToProve.key = 7; } },
    { name: "unexpected period", apply: (payload: ReturnType<typeof validationPayload>) => { payload.statToProve.period = 3000; } },
    { name: "missing second leaf", apply: (payload: any) => { delete payload.statToProve2; } },
    { name: "missing second proof", apply: (payload: any) => { delete payload.statProof2; } },
  ]) {
    it(`rejects ${mutation.name} without requesting another sequence`, async () => {
      const payload = validationPayload();
      mutation.apply(payload);
      const requests: unknown[][] = [];
      const gatherer = new ProofGatherer({
        getStatValidation: async (...args: unknown[]) => {
          requests.push(args);
          return payload;
        },
      } as any);
      const model = gatherer.getStatKeysForMarket(MarketType.NextGoalSide);
      if (model.length === 0) throw new Error("missing model");

      await gatherer.gatherProof(42, 77, model).then(
        () => expect.fail("proof gathering should reject"),
        (error: Error) => expect(error.message).to.include("upstreamPayloadDigest="),
      );
      expect(requests).to.deep.equal([[42, 77, 1, 2]]);
    });
  }

  it("uses Total leaves across ordinary markets and PE leaves for shootout", () => {
    const gatherer = new ProofGatherer({} as any);
    expect(gatherer.getStatKeysForMarket(MarketType.NextGoalSide)).to.deep.equal([
      { statKey: 1, period: 0 }, { statKey: 2, period: 0 },
    ]);
    expect(gatherer.getStatKeysForMarket(MarketType.RedCardInMatch)).to.deep.equal([
      { statKey: 5, period: 0 }, { statKey: 6, period: 0 },
    ]);
    expect(gatherer.getStatKeysForMarket(MarketType.PenaltyShootoutShot)).to.deep.equal([
      { statKey: 6001, period: 6000 }, { statKey: 6002, period: 6000 },
    ]);
  });
});
