import { expect } from "chai";
import { createHash } from "crypto";
import { MarketType } from "../src/domain/markets";
import { ProofGatherer } from "../src/settlement/proof-gatherer";

const hash = (value: number): number[] => Array(32).fill(value);
const node = (bytes: number[], isRightSibling: boolean) => ({ hash: bytes, isRightSibling });

function sha256(...chunks: Buffer[]): number[] {
  const hash = createHash("sha256");
  for (const chunk of chunks) hash.update(chunk);
  return Array.from(hash.digest());
}

function hashStat(stat: { key: number; value: number; period: number }): number[] {
  const key = Buffer.alloc(4);
  key.writeUInt32LE(stat.key);
  const value = Buffer.alloc(4);
  value.writeInt32LE(stat.value);
  const period = Buffer.alloc(4);
  period.writeInt32LE(stat.period);
  return sha256(key, value, period);
}

function validationPayload() {
  const statToProve = { key: 1, value: 3, period: 0 };
  const statToProve2 = { key: 2, value: 4, period: 0 };
  const leaf1 = hashStat(statToProve);
  const leaf2 = hashStat(statToProve2);
  const eventStatRoot = sha256(Buffer.from(leaf1), Buffer.from(leaf2));
  const subtreeSibling = hash(9);
  return {
    ts: 1_720_000_001_000,
    statToProve,
    statToProve2,
    eventStatRoot,
    summary: {
      fixtureId: 42,
      updateStats: {
        updateCount: 2,
        minTimestamp: 1_720_000_000_000,
        maxTimestamp: 1_720_000_005_000,
      },
      eventStatsSubTreeRoot: sha256(Buffer.from(eventStatRoot), Buffer.from(subtreeSibling)),
    },
    statProof: [node(leaf2, true)],
    statProof2: [node(leaf1, false)],
    subTreeProof: [node(subtreeSibling, true)],
    mainTreeProof: [],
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
