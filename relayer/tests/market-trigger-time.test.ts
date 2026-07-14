import { expect } from "chai";
import { MarketType } from "../src/domain/markets";
import { MarketTrigger, periodForMarket } from "../src/market/triggers";

describe("MarketTrigger synthetic market deadlines", () => {
  it("does not timeout a newly registered market when its deadline is in seconds converted to milliseconds", () => {
    const trigger = new MarketTrigger();
    const expiresAtSeconds = Math.floor(Date.now() / 1000) + 120;

    trigger.registerSyntheticMarket(42, 0, MarketType.GoalInWindow, expiresAtSeconds * 1000);

    expect(trigger.checkTimeouts(42)).to.deep.equal([]);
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
