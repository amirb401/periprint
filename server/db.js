// SQLite connection and schema (node:sqlite). Migrations are tracked in
// PRAGMA user_version; every timestamp is an epoch-ms integer.
import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','revoked')),
    status_reason TEXT,
    channel TEXT NOT NULL DEFAULT 'direct' CHECK (channel IN ('direct','appstore','playstore')),
    goo_id TEXT UNIQUE,
    goo_id_locked_at INTEGER,
    goo_id_verified INTEGER NOT NULL DEFAULT 0,
    limits TEXT,
    notes TEXT,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER
  );
  CREATE TABLE devices (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    public_key TEXT NOT NULL,
    platform TEXT,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    last_seen_at INTEGER,
    last_ip TEXT
  );
  CREATE UNIQUE INDEX devices_one_live ON devices(user_id) WHERE revoked_at IS NULL;
  CREATE TABLE activation_codes (
    code TEXT PRIMARY KEY,
    user_id INTEGER REFERENCES users(id),
    channel TEXT NOT NULL DEFAULT 'direct' CHECK (channel IN ('direct','appstore','playstore')),
    note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    used_at INTEGER,
    used_by_device_id INTEGER REFERENCES devices(id),
    revoked_at INTEGER
  );
  CREATE TABLE events (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    user_id INTEGER,
    device_id INTEGER,
    type TEXT NOT NULL,
    source TEXT,
    field TEXT,
    value TEXT,
    detail TEXT,
    ip TEXT
  );
  CREATE INDEX events_ts ON events(ts);
  CREATE INDEX events_user_ts ON events(user_id, ts);
  CREATE INDEX events_type_ts ON events(type, ts);
  CREATE TABLE goo_calls (
    minute INTEGER PRIMARY KEY,
    calls INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    challenges INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE admin (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    username TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    totp_secret TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE admin_sessions (
    token_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    ip TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE audit (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    before TEXT,
    after TEXT,
    ip TEXT
  );
  `,
];

export function openDb(file = ':memory:') {
  const db = new DatabaseSync(file);
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  let v = db.prepare('PRAGMA user_version').get().user_version;
  while (v < MIGRATIONS.length) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
    v++;
  }
  return db;
}

// Run fn inside a transaction (commit on return, roll back on throw).
// Re-entrant: inside an open transaction it becomes a savepoint, so a nested
// failure undoes only its own writes and the outer one still owns commit/rollback.
export function tx(db, fn) {
  if (db.isTransaction) {
    db.exec('SAVEPOINT tx');
    try { const r = fn(); db.exec('RELEASE tx'); return r; } catch (e) {
      if (db.isTransaction) { db.exec('ROLLBACK TO tx'); db.exec('RELEASE tx'); }
      throw e;
    }
  }
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
}
