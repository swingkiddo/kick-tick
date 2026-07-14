import { createHash } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { expect } from "chai";
import { ProofGatherer } from "../src/settlement/proof-gatherer";

interface ScoreStat {
  key: number;
  value: number;
  period: number;
}

interface HexProofNode {
  hash: string;
  isRightSibling: boolean;
}

interface ValidationResponse {
  ts: number;
  statToProve: ScoreStat;
  statToProve2: ScoreStat;
  eventStatRoot: string;
  summary: {
    fixtureId: number;
    updateStats: { updateCount: number; minTimestamp: number; maxTimestamp: number };
    eventStatsSubTreeRoot: string;
  };
  statProof: HexProofNode[];
  statProof2: HexProofNode[];
  subTreeProof: HexProofNode[];
  mainTreeProof: HexProofNode[];
}

interface SequenceFixture {
  provenance: { fixtureId: number; sequenceN: number; sequenceNPlusOne: number };
  scoreRecords: Array<{ sequence: number; stats: Record<string, number> }>;
  validations: Array<{ requestSequence: number; response: ValidationResponse; payloadDigest: string }>;
}

const fixture = JSON.parse(
  readFileSync(join(__dirname, "fixtures", "txline-exact-sequence.json"), "utf8"),
) as SequenceFixture;

function sha256(...values: Buffer[]): Buffer {
  return createHash("sha256").update(Buffer.concat(values)).digest();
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

function i64(value: number): Buffer {
  const encoded = Buffer.alloc(8);
  encoded.writeBigInt64LE(BigInt(value));
  return encoded;
}

function hashStat(stat: ScoreStat): Buffer {
  return sha256(u32(stat.key), i32(stat.value), i32(stat.period));
}

function hashSummary(summary: ValidationResponse["summary"]): Buffer {
  return sha256(
    i64(summary.fixtureId),
    i32(summary.updateStats.updateCount),
    i64(summary.updateStats.minTimestamp),
    i64(summary.updateStats.maxTimestamp),
    Buffer.from(summary.eventStatsSubTreeRoot, "hex"),
  );
}

function applyProof(leaf: Buffer, proof: HexProofNode[]): Buffer {
  return proof.reduce((current, node) => {
    const sibling = Buffer.from(node.hash, "hex");
    return node.isRightSibling ? sha256(current, sibling) : sha256(sibling, current);
  }, leaf);
}

function verifyResponse(response: ValidationResponse): string {
  const firstEventRoot = applyProof(hashStat(response.statToProve), response.statProof);
  const secondEventRoot = applyProof(hashStat(response.statToProve2), response.statProof2);
  expect(firstEventRoot.toString("hex")).to.equal(response.eventStatRoot);
  expect(secondEventRoot.toString("hex")).to.equal(response.eventStatRoot);

  const subTreeRoot = applyProof(firstEventRoot, response.subTreeProof);
  expect(subTreeRoot.toString("hex")).to.equal(response.summary.eventStatsSubTreeRoot);

  return applyProof(hashSummary(response.summary), response.mainTreeProof).toString("hex");
}

function apiPayload(response: ValidationResponse) {
  const nodes = (proof: HexProofNode[]) => proof.map((node) => ({
    hash: Array.from(Buffer.from(node.hash, "hex")),
    isRightSibling: node.isRightSibling,
  }));
  return {
    ...response,
    eventStatRoot: Array.from(Buffer.from(response.eventStatRoot, "hex")),
    summary: {
      ...response.summary,
      eventStatsSubTreeRoot: Array.from(Buffer.from(response.summary.eventStatsSubTreeRoot, "hex")),
    },
    statProof: nodes(response.statProof),
    statProof2: nodes(response.statProof2),
    subTreeProof: nodes(response.subTreeProof),
    mainTreeProof: nodes(response.mainTreeProof),
  };
}

function normalizedPayload(value: ReturnType<typeof apiPayload>): ValidationResponse {
  const nodes = (proof: Array<{ hash: number[]; isRightSibling: boolean }>) => proof.map((node) => ({
    hash: Buffer.from(node.hash).toString("hex"),
    isRightSibling: node.isRightSibling,
  }));
  return {
    ...value,
    eventStatRoot: Buffer.from(value.eventStatRoot).toString("hex"),
    summary: {
      ...value.summary,
      eventStatsSubTreeRoot: Buffer.from(value.summary.eventStatsSubTreeRoot).toString("hex"),
    },
    statProof: nodes(value.statProof),
    statProof2: nodes(value.statProof2),
    subTreeProof: nodes(value.subTreeProof),
    mainTreeProof: nodes(value.mainTreeProof),
  };
}

async function fetchLiveValidation(host: string, jwt: string, apiToken: string, sequence: number) {
  const query = new URLSearchParams({ fixtureId: "18218149", seq: String(sequence), statKey: "1", statKey2: "2" });
  const response = await fetch(`${host}/api/scores/stat-validation?${query}`, {
    headers: { Authorization: `Bearer ${jwt}`, "X-Api-Token": apiToken },
  });
  if (!response.ok) throw new Error(`TxLINE stat-validation ${response.status}: ${await response.text()}`);
  return response.json() as Promise<ReturnType<typeof apiPayload>>;
}

describe("TxLINE exact-sequence proof fixture", () => {
  const [sequenceN, retryN, sequenceNPlusOne] = fixture.validations;

  it("keeps the captured state at N separate from the change introduced at N+1", () => {
    const [recordN, recordNPlusOne] = fixture.scoreRecords;
    expect(recordN.sequence).to.equal(fixture.provenance.sequenceN);
    expect(recordNPlusOne.sequence).to.equal(fixture.provenance.sequenceNPlusOne);
    expect([recordN.stats["1"], recordN.stats["2"]]).to.deep.equal([1, 1]);
    expect([recordNPlusOne.stats["1"], recordNPlusOne.stats["2"]]).to.deep.equal([2, 1]);
    expect(sequenceN.response.statToProve.value).to.equal(recordN.stats["1"]);
    expect(sequenceNPlusOne.response.statToProve.value).to.equal(recordNPlusOne.stats["1"]);
    expect(sequenceN.response.eventStatRoot).not.to.equal(sequenceNPlusOne.response.eventStatRoot);
  });

  it("authenticates both participant leaves through one summary and daily root", () => {
    const rootN = verifyResponse(sequenceN.response);
    const rootNPlusOne = verifyResponse(sequenceNPlusOne.response);
    expect(rootN).to.match(/^[a-f0-9]{64}$/);
    expect(rootNPlusOne).to.match(/^[a-f0-9]{64}$/);
    expect(rootNPlusOne).not.to.equal(rootN);
  });

  it("returns equivalent verifiable state when the same sequence is retried", async () => {
    const responses = [sequenceN.response, retryN.response].map(apiPayload);
    const requests: number[] = [];
    const gatherer = new ProofGatherer({
      getStatValidation: async (_fixtureId: number, sequence: number) => {
        requests.push(sequence);
        return responses.shift();
      },
    } as any);
    const expectedLeaves = [{ statKey: 1, period: 4 }, { statKey: 2, period: 4 }] as const;

    const first = await gatherer.gatherProof(fixture.provenance.fixtureId, sequenceN.requestSequence, expectedLeaves);
    const second = await gatherer.gatherProof(fixture.provenance.fixtureId, retryN.requestSequence, expectedLeaves);

    expect(requests).to.deep.equal([fixture.provenance.sequenceN, fixture.provenance.sequenceN]);
    expect(second).to.deep.equal(first);
    expect(retryN.payloadDigest).to.equal(sequenceN.payloadDigest);
    expect(verifyResponse(retryN.response)).to.equal(verifyResponse(sequenceN.response));
  });

  it("shows that legacy proof bytes authenticate state but not the requested sequence", () => {
    expect(sequenceN.requestSequence).to.not.equal(sequenceNPlusOne.requestSequence);

    // requestSequence is transport metadata: neither ScoreStat nor ScoresBatchSummary serializes it.
    const relabelledRequest = { ...sequenceN, requestSequence: sequenceNPlusOne.requestSequence };
    expect(verifyResponse(relabelledRequest.response)).to.equal(verifyResponse(sequenceN.response));
    expect(relabelledRequest.response).to.deep.equal(sequenceN.response);
  });

  it("checks the same exact-sequence contract against live TxLINE when enabled", async function () {
    if (process.env.TXLINE_LIVE_TEST !== "true") this.skip();
    const apiToken = process.env.TXLINE_API_TOKEN;
    if (!apiToken) throw new Error("TXLINE_API_TOKEN is required for TXLINE_LIVE_TEST=true");
    const host = (process.env.TXLINE_API_HOST || "https://txline-dev.txodds.com").replace(/\/+$/, "");
    const auth = await fetch(`${host}/auth/guest/start`, { method: "POST" });
    if (!auth.ok) throw new Error(`TxLINE guest auth ${auth.status}: ${await auth.text()}`);
    const { token } = await auth.json() as { token?: string };
    if (!token) throw new Error("TxLINE guest auth response is missing token");

    const [firstN, secondN, liveNPlusOne] = await Promise.all([
      fetchLiveValidation(host, token, apiToken, fixture.provenance.sequenceN),
      fetchLiveValidation(host, token, apiToken, fixture.provenance.sequenceN),
      fetchLiveValidation(host, token, apiToken, fixture.provenance.sequenceNPlusOne),
    ]);
    expect(secondN).to.deep.equal(firstN);
    expect([firstN.statToProve.value, firstN.statToProve2.value]).to.deep.equal([1, 1]);
    expect([liveNPlusOne.statToProve.value, liveNPlusOne.statToProve2.value]).to.deep.equal([2, 1]);
    expect(verifyResponse(normalizedPayload(firstN))).to.match(/^[a-f0-9]{64}$/);
    expect(verifyResponse(normalizedPayload(liveNPlusOne))).to.match(/^[a-f0-9]{64}$/);
  });
});
