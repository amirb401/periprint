// The single admin account, its sessions, and the audit trail.

export const getAdmin = (db) => db.prepare('SELECT * FROM admin WHERE id = 1').get() ?? null;

// true when created, false when an admin already exists.
export function createAdmin(db, { username, passwordHash, totpSecret, now }) {
  return db.prepare(`INSERT INTO admin (id, username, password_hash, totp_secret, created_at)
      VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`).run(username, passwordHash, totpSecret, now).changes === 1;
}

export function createAdminSession(db, { tokenHash, expiresAt, ip, now }) {
  db.prepare('INSERT INTO admin_sessions (token_hash, expires_at, ip, created_at) VALUES (?, ?, ?, ?)')
    .run(tokenHash, expiresAt, ip ?? null, now);
}

export const getAdminSession = (db, tokenHash) =>
  db.prepare('SELECT * FROM admin_sessions WHERE token_hash = ?').get(tokenHash) ?? null;

export function deleteAdminSession(db, tokenHash) {
  db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(tokenHash);
}

const json = (v) => (v === undefined || v === null ? null : JSON.stringify(v));

export function addAudit(db, { ts, action, target = null, before, after, ip = null }) {
  db.prepare('INSERT INTO audit (ts, action, target, before, after, ip) VALUES (?, ?, ?, ?, ?, ?)')
    .run(ts, action, target, json(before), json(after), ip);
}

export function listAudit(db, { limit = 100, before } = {}) {
  return before != null
    ? db.prepare('SELECT * FROM audit WHERE id < ? ORDER BY id DESC LIMIT ?').all(before, limit)
    : db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit);
}
