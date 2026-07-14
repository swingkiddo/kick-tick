export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "initial_clob",
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS markets (
        market TEXT PRIMARY KEY, fixture_id TEXT NOT NULL, market_type TEXT NOT NULL, market_seq TEXT NOT NULL,
        outcome_count INTEGER NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL,
        chain_fill_sequence TEXT NOT NULL DEFAULT '0', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY, market TEXT NOT NULL REFERENCES markets(market), owner TEXT NOT NULL, signature TEXT NOT NULL,
        version INTEGER NOT NULL, network TEXT NOT NULL, program_id TEXT NOT NULL, side TEXT NOT NULL,
        outcome_index INTEGER NOT NULL, price_bps INTEGER NOT NULL, nonce TEXT NOT NULL,
        original_quantity TEXT NOT NULL, remaining_quantity TEXT NOT NULL, pending_quantity TEXT NOT NULL DEFAULT '0',
        status TEXT NOT NULL, priority_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS orders_owner_nonce ON orders(owner, nonce);
      CREATE INDEX IF NOT EXISTS orders_book ON orders(market, outcome_index, side, status, price_bps, priority_at);
      CREATE TABLE IF NOT EXISTS fills (
        id TEXT PRIMARY KEY, market TEXT NOT NULL REFERENCES markets(market), market_sequence TEXT NOT NULL,
        kind TEXT NOT NULL, maker_order_ids TEXT NOT NULL, taker_order_ids TEXT NOT NULL,
        buyer TEXT, seller TEXT, outcome_index INTEGER, prices_bps TEXT NOT NULL, quantity TEXT NOT NULL,
        status TEXT NOT NULL, tx_signature TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS fills_market_sequence ON fills(market, market_sequence);
      CREATE INDEX IF NOT EXISTS fills_pending ON fills(status, market);
      CREATE TABLE IF NOT EXISTS nonces (
        owner TEXT NOT NULL, nonce TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(owner, nonce)
      );`,
  },
  {
    version: 2,
    name: "lifecycle",
    sql: `
      CREATE TABLE IF NOT EXISTS fixture_cursors (
        fixture_id TEXT PRIMARY KEY,
        last_seq INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS market_actions (
        id TEXT PRIMARY KEY,
        fixture_id TEXT NOT NULL,
        market TEXT NOT NULL REFERENCES markets(market),
        action_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS market_actions_active_unique
        ON market_actions(market, action_type)
        WHERE status IN ('PENDING', 'RUNNING');
      CREATE INDEX IF NOT EXISTS market_actions_pending
        ON market_actions(status, fixture_id, created_at);`,
  },
  {
    version: 3,
    name: "matches",
    sql: `
      CREATE TABLE IF NOT EXISTS matches (
        fixture_id TEXT PRIMARY KEY,
        match TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        competition_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        onchain_seen_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS matches_status ON matches(status);`,
  },
  {
    version: 4,
    name: "order_chain_references",
    sql: "ALTER TABLE orders ADD COLUMN order_pda TEXT; ALTER TABLE orders ADD COLUMN create_tx_signature TEXT;",
  },
  {
    version: 5,
    name: "order_cleanup",
    sql: `
      CREATE TABLE IF NOT EXISTS order_cleanup (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id),
        order_pda TEXT NOT NULL,
        market TEXT NOT NULL REFERENCES markets(market),
        owner TEXT NOT NULL,
        action_type TEXT NOT NULL,
        status TEXT NOT NULL,
        tx_signature TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS order_cleanup_active
        ON order_cleanup(order_id, action_type)
        WHERE status IN ('PENDING', 'RUNNING', 'FAILED');
      CREATE INDEX IF NOT EXISTS order_cleanup_pending ON order_cleanup(status, market, created_at);`,
  },
  {
    version: 6,
    name: "numeric_fill_sequence",
    sql: `
      DROP INDEX fills_market_sequence;
      DROP INDEX fills_pending;
      CREATE TABLE fills_next (
        id TEXT PRIMARY KEY,
        market TEXT NOT NULL REFERENCES markets(market),
        market_sequence INTEGER NOT NULL CHECK (market_sequence >= 0),
        kind TEXT NOT NULL,
        maker_order_ids TEXT NOT NULL,
        taker_order_ids TEXT NOT NULL,
        buyer TEXT,
        seller TEXT,
        outcome_index INTEGER,
        prices_bps TEXT NOT NULL,
        quantity TEXT NOT NULL,
        status TEXT NOT NULL,
        tx_signature TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO fills_next SELECT
        id, market, CAST(market_sequence AS INTEGER), kind, maker_order_ids, taker_order_ids,
        buyer, seller, outcome_index, prices_bps, quantity, status, tx_signature, error, created_at, updated_at
      FROM fills;
      DROP TABLE fills;
      ALTER TABLE fills_next RENAME TO fills;
      CREATE UNIQUE INDEX fills_market_sequence ON fills(market, market_sequence);
      CREATE INDEX fills_pending ON fills(status, market);
      CREATE INDEX fills_active_sequence ON fills(market, market_sequence)
        WHERE status IN ('MATCHED', 'SUBMITTED', 'UNKNOWN');`,
  },
  {
    version: 7,
    name: "market_scoped_order_lifetime",
    sql: `
      DROP INDEX order_cleanup_active;
      DROP INDEX order_cleanup_pending;
      DROP TABLE order_cleanup;
      DELETE FROM fills;
      DELETE FROM orders;
      DROP INDEX orders_owner_nonce;
      DROP INDEX orders_book;
      CREATE TABLE orders_next (
        id TEXT PRIMARY KEY, market TEXT NOT NULL REFERENCES markets(market), owner TEXT NOT NULL, signature TEXT NOT NULL,
        version INTEGER NOT NULL, network TEXT NOT NULL, program_id TEXT NOT NULL, side TEXT NOT NULL,
        outcome_index INTEGER NOT NULL, price_bps INTEGER NOT NULL, nonce TEXT NOT NULL,
        original_quantity TEXT NOT NULL, remaining_quantity TEXT NOT NULL, pending_quantity TEXT NOT NULL DEFAULT '0',
        order_pda TEXT, create_tx_signature TEXT,
        status TEXT NOT NULL, priority_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      DROP TABLE orders;
      ALTER TABLE orders_next RENAME TO orders;
      CREATE UNIQUE INDEX orders_owner_nonce ON orders(owner, nonce);
      CREATE INDEX orders_book ON orders(market, outcome_index, side, status, price_bps, priority_at);
      CREATE TABLE order_cleanup (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id),
        order_pda TEXT NOT NULL,
        market TEXT NOT NULL REFERENCES markets(market),
        owner TEXT NOT NULL,
        action_type TEXT NOT NULL,
        status TEXT NOT NULL,
        tx_signature TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX order_cleanup_active
        ON order_cleanup(order_id, action_type)
        WHERE status IN ('PENDING', 'RUNNING', 'FAILED');
      CREATE INDEX order_cleanup_pending ON order_cleanup(status, market, created_at);`,
  },
  {
    version: 8,
    name: "permissionless_market_terminal_cleanup",
    sql: `
      UPDATE orders SET status='CLEANUP_PENDING' WHERE status='CANCEL_PENDING';
      UPDATE order_cleanup
      SET id='MARKET_TERMINAL:' || order_pda, action_type='MARKET_TERMINAL'
      WHERE action_type='CANCEL_AFTER_LOCK';`,
  },
  {
    version: 9,
    name: "durable_settlement_sequence",
    sql: `
      ALTER TABLE market_actions ADD COLUMN settlement_sequence INTEGER
        CHECK (settlement_sequence IS NULL OR settlement_sequence > 0);
      UPDATE market_actions
      SET settlement_sequence = CAST(json_extract(payload_json, '$.settlementSeq') AS INTEGER)
      WHERE action_type = 'RESOLVE_ONCHAIN'
        AND json_type(payload_json, '$.settlementSeq') = 'integer'
        AND CAST(json_extract(payload_json, '$.settlementSeq') AS INTEGER) > 0;`,
  },
  {
    version: 10,
    name: "durable_v3_settlement_proofs",
    sql: `
      CREATE TABLE settlement_proofs (
        fixture_id TEXT NOT NULL,
        settlement_sequence INTEGER NOT NULL CHECK (settlement_sequence > 0),
        proof_version TEXT NOT NULL CHECK (proof_version = 'v3'),
        stat_keys TEXT NOT NULL,
        payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64),
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (fixture_id, settlement_sequence, proof_version, stat_keys)
      );`,
  },
  {
    version: 11,
    name: "terminal_market_resolution",
    sql: `
      UPDATE markets SET state='LOCKED' WHERE state='RESOLVED_PENDING';
      DELETE FROM market_actions WHERE action_type='CONFIRM';`,
  },
  {
    version: 12,
    name: "explicit_fill_kinds",
    sql: `
      DROP INDEX fills_market_sequence;
      DROP INDEX fills_pending;
      DROP INDEX fills_active_sequence;
      CREATE TABLE fills_next (
        id TEXT PRIMARY KEY,
        market TEXT NOT NULL REFERENCES markets(market),
        market_sequence INTEGER NOT NULL CHECK (market_sequence >= 0),
        kind TEXT NOT NULL CHECK (kind IN ('DIRECT', 'MINT', 'MERGE')),
        maker_order_ids TEXT NOT NULL,
        taker_order_ids TEXT NOT NULL,
        buyer TEXT,
        seller TEXT,
        outcome_index INTEGER,
        prices_bps TEXT NOT NULL,
        quantity TEXT NOT NULL,
        status TEXT NOT NULL,
        tx_signature TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO fills_next SELECT
        id, market, market_sequence,
        CASE kind WHEN 'COMPLETE_SET' THEN 'MINT' ELSE kind END,
        maker_order_ids, taker_order_ids, buyer, seller, outcome_index, prices_bps,
        quantity, status, tx_signature, error, created_at, updated_at
      FROM fills;
      DROP TABLE fills;
      ALTER TABLE fills_next RENAME TO fills;
      CREATE UNIQUE INDEX fills_market_sequence ON fills(market, market_sequence);
      CREATE INDEX fills_pending ON fills(status, market);
      CREATE INDEX fills_active_sequence ON fills(market, market_sequence)
        WHERE status IN ('MATCHED', 'SUBMITTED', 'UNKNOWN', 'FAILED_RETRYABLE');`,
  },
];
