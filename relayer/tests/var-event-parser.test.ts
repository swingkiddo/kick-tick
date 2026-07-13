import { expect } from "chai";
import { parseFootballEvent } from "../src/domain/football/event-parser";
import { SoccerAction, VarType } from "../src/domain/football/types";
import { normalizeScoreEvent } from "../src/infrastructure/txline/score-mapper";

function parseVar(type?: string) {
  const update = normalizeScoreEvent({
    FixtureId: 42,
    Action: "var",
    Id: 7,
    Seq: 10,
    Ts: 1_700_000_000,
    Confirmed: false,
    Data: type === undefined ? {} : { Type: type },
  });
  const result = parseFootballEvent(update);
  if (result.kind !== "event" || result.event.action !== SoccerAction.Var) {
    throw new Error("expected a VAR event");
  }
  return result.event;
}

describe("VAR event parsing", () => {
  it("leaves varType undefined when TxLINE omits Data.Type", () => {
    expect(parseVar().varType).to.equal(undefined);
  });

  it("preserves every documented VAR type", () => {
    expect(parseVar("Goal").varType).to.equal(VarType.Goal);
    expect(parseVar("MistakenIdentity").varType).to.equal(VarType.MistakenIdentity);
  });

  it("does not reinterpret an unknown VAR type as Goal", () => {
    expect(parseVar("FutureType").varType).to.equal(undefined);
  });
});
