import { expect } from "chai";
import { Keypair } from "@solana/web3.js";
import { MarketType, type MarketCommand } from "../src/domain/markets";
import { MarketTrigger, periodForMarket } from "../src/market/triggers";
import { SoccerAction, StatusId, type MatchState } from "../src/domain/football/types";

describe("MarketTrigger synthetic market deadlines", () => {
  it("does not timeout a newly registered market when its deadline is in seconds converted to milliseconds", () => {
    const trigger = new MarketTrigger();
    const expiresAtSeconds = Math.floor(Date.now() / 1000) + 120;

    trigger.registerSyntheticMarket(42, 0, MarketType.GoalInWindow, expiresAtSeconds * 1000);

    expect(trigger.checkTimeouts(42)).to.deep.equal([]);
  });

  it("blocks an expired oracle market when no proof-ready boundary was observed", () => {
    const trigger = new MarketTrigger();
    trigger.restoreMarkets(
      [{ fixture_id: "42", market_seq: "1", market_type: MarketType.GoalInWindow, state: "OPEN", expires_at: Math.floor(Date.now() / 1000) - 1 }],
      new Map([[42, "match"]]),
      new Map([[42, 999]]),
    );

    const [action] = trigger.checkTimeouts(42) as Array<Extract<MarketCommand, { type: "resolve_market_onchain" }>>;
    expect(action.settlementSeq).to.equal(null);
  });

  it("pins the last pre-deadline boundary instead of the latest fixture cursor", () => {
    const trigger = new MarketTrigger();
    const deadline = Date.now() - 1_000;
    trigger.restoreMarkets(
      [{ fixture_id: "42", market_seq: "1", market_type: MarketType.GoalInWindow, state: "OPEN", expires_at: Math.floor(deadline / 1000) }],
      new Map([[42, "match"]]),
      new Map([[42, 999]]),
    );
    const matchPda = Keypair.generate().publicKey;
    const state: MatchState = {
      fixtureId: 42, matchPda, matchPdaBump: 1, status: StatusId.SecondHalf,
      currentPeriod: "H2", homeScore: 0, awayScore: 0, matchClockMs: 1,
      lastEventAt: deadline, marketCounter: 1, participants: { home: "home", away: "away" }, stats: {},
    };
    trigger.processEvent({
      action: SoccerAction.ScoreAdjustment,
      score: {},
      metadata: {
        fixtureId: 42,
        txLineSequence: 77,
        occurredAt: Math.floor(deadline / 1000) * 1000 - 1,
        gameState: "H2",
        sourceMessageId: "boundary",
      },
    }, 42, state);

    const [action] = trigger.checkTimeouts(42) as Array<Extract<MarketCommand, { type: "resolve_market_onchain" }>>;
    expect(action.settlementSeq).to.equal(77);
  });
});

describe("MarketTrigger canonical periods", () => {
  it("keeps ordinary H1, H2, and extra-time markets on cumulative Total", () => {
    for (const marketType of [
      MarketType.NextGoalSide,
      MarketType.GoalInWindow,
      MarketType.NextCorner,
      MarketType.CornerInWindow,
      MarketType.NextYellowCard,
      MarketType.YellowCardInWindow,
      MarketType.RedCardInMatch,
    ]) {
      expect(periodForMarket(marketType)).to.equal(0);
    }
  });

  it("uses the PE period only for penalty-shootout markets", () => {
    expect(periodForMarket(MarketType.PenaltyShootoutShot)).to.equal(6000);
  });
});
