import { expect } from "chai";
import Database from "better-sqlite3";
import { ClobStore } from "../src/clob/store";
import { MIGRATIONS } from "../src/clob/persistence/migrations";

describe("ClobStore durable relayer state", () => {
  let store: ClobStore;

  beforeEach(() => {
    store = new ClobStore(":memory:");
  });

  afterEach(() => {
    store.close();
  });

  it("advances a fixture cursor without accepting duplicate or stale sequences", () => {
    expect(store.advanceFixtureCursor("42", 10)).to.equal(true);
    expect(store.advanceFixtureCursor("42", 10)).to.equal(false);
    expect(store.advanceFixtureCursor("42", 9)).to.equal(false);
    expect(store.getFixtureCursor("42")?.last_seq).to.equal(10);
    expect(store.advanceFixtureCursor("42", 11)).to.equal(true);
    expect(store.getFixtureCursor("42")?.last_seq).to.equal(11);
  });

  it("persists and transitions recovery actions", () => {
    store.upsertMarket({
      market: "market-42", fixture_id: "42", market_type: "NextGoalSide", market_seq: "1",
      outcome_count: 3, expires_at: 1_800_000_000, state: "LOCKED",
    });
    store.insertMarketAction({
      id: "resolve-42-1", fixture_id: "42", market: "market-42", action_type: "RESOLVE_ONCHAIN",
      settlement_sequence: 101, payload_json: JSON.stringify({ settlementSeq: 101 }), status: "PENDING",
    });

    store.markMarketActionRunning("resolve-42-1");
    expect(store.getMarketAction("resolve-42-1")).to.include({ status: "RUNNING", attempts: 1, settlement_sequence: 101 });

    store.updateMarketAction("resolve-42-1", "FAILED", "proof unavailable");
    expect(store.getMarketAction("resolve-42-1")).to.include({ status: "FAILED", error: "proof unavailable" });
  });

  it("removes legacy confirmation work and restores pending markets to Locked", () => {
    store.upsertMarket({
      market: "legacy-market", fixture_id: "42", market_type: "VARCheck", market_seq: "2",
      outcome_count: 2, expires_at: 1_800_000_000, state: "LOCKED",
    });
    store.db.prepare("UPDATE markets SET state='RESOLVED_PENDING' WHERE market=?").run("legacy-market");
    store.db.prepare(`INSERT INTO market_actions
      (id,fixture_id,market,action_type,settlement_sequence,payload_json,status,attempts,error,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
        "legacy-confirm", "42", "legacy-market", "CONFIRM", null,
        JSON.stringify({ type: "confirm_market" }), "PENDING", 0, null, 1, 1,
      );

    store.db.exec(MIGRATIONS.find(migration => migration.name === "terminal_market_resolution")!.sql);

    expect(store.getMarket("legacy-market")?.state).to.equal("LOCKED");
    expect(store.db.prepare("SELECT COUNT(*) AS count FROM market_actions WHERE action_type='CONFIRM'").get()).to.deep.equal({ count: 0n });
  });

  it("persists and idempotently updates on-chain matches", () => {
    store.upsertMatch({
      fixture_id: "1783771409225", match: "MatchPda", status: "PENDING",
      home_team: "Home FC", away_team: "Away FC", competition_id: 0,
      created_at: 1_783_771_409_000,
    });

    expect(store.getMatch("1783771409225")).to.include({
      match: "MatchPda", status: "PENDING", home_team: "Home FC",
    });

    store.upsertMatch({
      fixture_id: "1783771409225", match: "MatchPda", status: "LIVE",
      home_team: "Home FC", away_team: "Away FC", competition_id: 0,
      created_at: 1_783_771_409_000,
    });

    expect(store.listMatches()).to.have.length(1);
    expect(store.getMatch("1783771409225")?.status).to.equal("LIVE");
  });

  it("migrates COMPLETE_SET fills to MINT without losing state and rejects unknown kinds", () => {
    const db = new Database(":memory:");
    const fillKindMigration = MIGRATIONS.find(migration => migration.name === "explicit_fill_kinds")!;
    try {
      for (const migration of MIGRATIONS.filter(migration => migration.version < fillKindMigration.version)) db.exec(migration.sql);
      db.prepare(`INSERT INTO markets
        (market,fixture_id,market_type,market_seq,outcome_count,expires_at,state,chain_fill_sequence,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run("legacy", "1", "GoalInWindow", "1", 2, 2_000_000_000, "OPEN", "0", 1, 1);
      db.prepare(`INSERT INTO fills
        (id,market,market_sequence,kind,maker_order_ids,taker_order_ids,prices_bps,quantity,status,tx_signature,error,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          "legacy-fill", "legacy", 0, "COMPLETE_SET", '["yes"]', '["no"]', "[5500,4500]", "100",
          "SUBMITTED", "durable-signature", "ambiguous confirmation", 10, 20,
        );

      db.exec(fillKindMigration.sql);

      expect(db.prepare("SELECT kind,status,tx_signature,error,created_at,updated_at FROM fills WHERE id=?").get("legacy-fill")).to.deep.equal({
        kind: "MINT", status: "SUBMITTED", tx_signature: "durable-signature",
        error: "ambiguous confirmation", created_at: 10, updated_at: 20,
      });
      expect(() => db.prepare(`INSERT INTO fills
        (id,market,market_sequence,kind,maker_order_ids,taker_order_ids,prices_bps,quantity,status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
          "bad", "legacy", 1, "COMPLETE_SET", "[]", "[]", "[]", "100", "MATCHED", 1, 1,
        )).to.throw("CHECK constraint failed");
    } finally {
      db.close();
    }
  });
});
