import { expect } from "chai";
import { createHash } from "crypto";
import { MarketType } from "../src/domain/markets";
import { ProofGatherer, type SettlementProofStore } from "../src/settlement/proof-gatherer";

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

function payload() {
  const stat1 = { key: 1, value: 3, period: 0 };
  const stat2 = { key: 2, value: 4, period: 0 };
  const leaf1 = hashStat(stat1);
  const leaf2 = hashStat(stat2);
  const eventStatRoot = sha256(Buffer.from(leaf1), Buffer.from(leaf2));
  const subtreeSibling = hash(9);
  return {
    eventStatRoot,
    summary: {
      fixtureId: 42,
      updateStats: { updateCount: 9, minTimestamp: 1_720_000_000_000, maxTimestamp: 1_720_000_001_000 },
      eventStatsSubTreeRoot: sha256(Buffer.from(eventStatRoot), Buffer.from(subtreeSibling)),
    },
    subTreeProof: [node(subtreeSibling, true)],
    mainTreeProof: [],
    statsToProve: [
      { stat: stat1, statProof: [node(leaf2, true)] },
      { stat: stat2, statProof: [node(leaf1, false)] },
    ],
    multiproof: { indices: [2, 3], hashes: [node(hash(7), false), node(hash(8), false)] },
  };
}

class MemoryProofStore implements SettlementProofStore {
  record?: {
    fixture_id: string;
    settlement_sequence: number;
    proof_version: "v3";
    stat_keys: string;
    payload_digest: string;
    payload_json: string;
  };

  getSettlementProof(fixtureId: number, sequence: number, statKeys: readonly number[]) {
    if (!this.record) return undefined;
    if (this.record.fixture_id !== String(fixtureId) || this.record.settlement_sequence !== sequence || this.record.stat_keys !== statKeys.join(",")) return undefined;
    return this.record;
  }

  persistSettlementProof(record: NonNullable<MemoryProofStore["record"]>) {
    this.record = record;
    return record;
  }
}

describe("TxLINE V3 multiproof gathering", () => {
  it("forwards authenticated leaves and multiproof arrays unchanged and persists their sequence identity", async () => {
    const upstream = payload();
    const requests: unknown[][] = [];
    const store = new MemoryProofStore();
    const gatherer = new ProofGatherer({
      getStatValidationV3: async (...args: unknown[]) => {
        requests.push(args);
        return upstream;
      },
    } as any, "v3", store);
    const model = gatherer.getStatKeysForMarket(MarketType.NextGoalSide);
    if (model.length === 0) throw new Error("missing stat model");

    const proof = await gatherer.gatherProof(42, 99, model);
    expect(requests).to.deep.equal([[42, 99, [1, 2]]]);
    expect(proof.version).to.equal("v3");
    if (proof.version !== "v3") throw new Error("expected V3 proof");
    expect(proof.leaves[0].stat).to.equal(upstream.statsToProve[0].stat);
    expect(proof.leaves[1].stat).to.equal(upstream.statsToProve[1].stat);
    expect(proof.leafIndices).to.equal(upstream.multiproof.indices);
    expect(proof.multiproofHashes.map((entry) => entry.hash)).to.deep.equal(upstream.multiproof.hashes.map((entry) => entry.hash));
    expect(store.record).to.include({ fixture_id: "42", settlement_sequence: 99, proof_version: "v3", stat_keys: "1,2" });
  });

  it("reuses the stored payload after restart instead of fetching a newer proof", async () => {
    const store = new MemoryProofStore();
    const model = new ProofGatherer({} as any).getStatKeysForMarket(MarketType.NextGoalSide);
    if (model.length === 0) throw new Error("missing stat model");
    const first = new ProofGatherer({ getStatValidationV3: async () => payload() } as any, "v3", store);
    const original = await first.gatherProof(42, 99, model);

    let requests = 0;
    const restarted = new ProofGatherer({ getStatValidationV3: async () => { requests++; throw new Error("must not fetch"); } } as any, "v3", store);
    const replay = await restarted.gatherProof(42, 99, model);
    expect(requests).to.equal(0);
    expect(replay.upstreamPayloadDigest).to.equal(original.upstreamPayloadDigest);
  });

  for (const mutation of [
    { name: "reordered leaves", apply: (value: ReturnType<typeof payload>) => value.statsToProve.reverse() },
    { name: "reordered indices", apply: (value: ReturnType<typeof payload>) => value.multiproof.indices.reverse() },
    { name: "modified authenticated stat", apply: (value: ReturnType<typeof payload>) => { value.statsToProve[0].stat.value++; } },
    { name: "missing proof hash bytes", apply: (value: ReturnType<typeof payload>) => { value.multiproof.hashes[0].hash.pop(); } },
  ]) {
    it(`rejects ${mutation.name} without V2 fallback`, async () => {
      const upstream = payload();
      mutation.apply(upstream);
      let v2Requests = 0;
      const gatherer = new ProofGatherer({
        getStatValidationV3: async () => upstream,
        getStatValidation: async () => { v2Requests++; throw new Error("V2 fallback is forbidden"); },
      } as any, "v3");
      const model = gatherer.getStatKeysForMarket(MarketType.NextGoalSide);
      if (model.length === 0) throw new Error("missing stat model");
      await gatherer.gatherProof(42, 99, model).then(
        () => expect.fail("malformed V3 payload must fail closed"),
        (error: Error) => expect(error.message).to.include("upstreamPayloadDigest="),
      );
      expect(v2Requests).to.equal(0);
    });
  }
});
