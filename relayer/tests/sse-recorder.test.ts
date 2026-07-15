import fs from "fs";
import os from "os";
import path from "path";
import { expect } from "chai";
import { SseRecorder, TARGET_FIXTURE_ID } from "../src/recorder/sse-recorder";

describe("SseRecorder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicktick-recorder-"));
  const dates = [new Date("2026-07-15T01:02:03.456Z"), new Date("2026-07-15T01:02:04.000Z")];
  const recorder = new SseRecorder(dir, () => dates.shift() || new Date("2026-07-15T01:02:05.000Z"));

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("persists raw messages before best-effort target-fixture metadata", () => {
    recorder.recordMessage({ connectionId: 3, id: "upstream-7", event: "scores", data: JSON.stringify({ FixtureId: TARGET_FIXTURE_ID, Seq: 42, Action: "goal" }) });
    const entry = JSON.parse(fs.readFileSync(recorder.filePath, "utf8").trim());
    expect(entry).to.include({ type: "message", connectionId: 3, rawData: JSON.stringify({ FixtureId: TARGET_FIXTURE_ID, Seq: 42, Action: "goal" }), fixtureId: TARGET_FIXTURE_ID, seq: 42, action: "goal", isTargetFixture: true });
    expect(entry.upstream).to.deep.equal({ id: "upstream-7", event: "scores" });
  });

  it("records malformed JSON and lifecycle/reconnect entries without stopping", () => {
    recorder.recordMessage({ connectionId: 3, data: "not-json" });
    recorder.recordLifecycle({ lifecycle: "connect", connectionId: 4 });
    recorder.recordLifecycle({ lifecycle: "disconnect", connectionId: 4 });
    recorder.recordLifecycle({ lifecycle: "reconnect", connectionId: 4, attempt: 1 });
    const entries = fs.readFileSync(recorder.filePath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(entries[1]).to.include({ type: "message", rawData: "not-json" });
    expect(entries[1].jsonError).to.be.a("string");
    expect(entries.slice(2).map((entry) => entry.lifecycle)).to.deep.equal(["connect", "disconnect", "reconnect"]);
    expect(entries[4]).to.include({ connectionId: 4, attempt: 1 });
  });
});
