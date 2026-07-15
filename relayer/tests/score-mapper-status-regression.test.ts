import { expect } from "chai";
import { parseFootballEvent } from "../src/domain/football/event-parser";
import { SoccerAction, StatusId } from "../src/domain/football/types";
import { normalizeScoreEvent, normalizeScoresRecord } from "../src/infrastructure/txline/score-mapper";

describe("TxLINE status precedence", () => {
  it("uses StatusId when GameState is stale", () => {
    const update = normalizeScoreEvent({
      FixtureId: 605,
      Action: "goal",
      GameState: "scheduled",
      StatusId: StatusId.SecondHalf,
      Id: 1,
      Seq: 2,
      Ts: 1_700_000_000,
    });

    expect(update.gameState).to.equal("H2");
    expect(update.statusId).to.equal(StatusId.SecondHalf);
  });

  it("parses a status event from root StatusId despite stale GameState", () => {
    const update = normalizeScoreEvent({
      FixtureId: 605,
      Action: "status",
      GameState: "scheduled",
      StatusId: StatusId.FirstHalf,
      Id: 1,
      Seq: 2,
      Ts: 1_700_000_000,
    });

    const result = parseFootballEvent(update);
    expect(result.kind).to.equal("event");
    if (result.kind === "event") {
      expect(result.event.action).to.equal(SoccerAction.Status);
      expect(result.event.statusId).to.equal(StatusId.FirstHalf);
    }
  });

  it("keeps numeric status precedence for score snapshots", () => {
    const record = normalizeScoresRecord({
      FixtureId: 605,
      GameState: "scheduled",
      StatusId: StatusId.SecondHalf,
      Seq: 2,
      Ts: 1_700_000_000,
    });

    expect(record.gameState).to.equal(StatusId.SecondHalf);
  });
});
