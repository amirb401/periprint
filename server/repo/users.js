// Users: accounts, status, per-user limits, and the once-only Goo ID.
import { GO_ID_RE } from '../../src/integrations/goSources.js';

// Goo IDs are stored lowercase (owner decision 2026-12-24): case-insensitive, unique ignoring case.
const normGooId = (s) => String(s ?? '').trim().toLowerCase();

const parse = (r) => (r ? { ...r, limits: r.limits ? JSON.parse(r.limits) : null } : null);

export function createUser(db, { name, email, channel = 'direct', now = Date.now() }) {
  return Number(db.prepare('INSERT INTO users (name, email, channel, created_at) VALUES (?, ?, ?, ?)')
    .run(name, email, channel, now).lastInsertRowid);
}

export function getUser(db, id) {
  return parse(db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null);
}

export function findUserByGooId(db, gooId) {
  return parse(db.prepare('SELECT * FROM users WHERE goo_id = ?').get(normGooId(gooId)) ?? null);
}

export function listUsers(db, { q, status, limit = 50, offset = 0 } = {}) {
  const where = []; const args = [];
  if (q) {
    const like = `%${String(q).replace(/[\\%_]/g, '\\$&')}%`;
    where.push(`(name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR goo_id LIKE ? ESCAPE '\\')`);
    args.push(like, like, like);
  }
  if (status) { where.push('status = ?'); args.push(status); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM users ${w}`).get(...args).n;
  const rows = db.prepare(`SELECT * FROM users ${w} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...args, limit, offset).map(parse);
  return { rows, total };
}

const PATCH_COLS = { name: 'name', email: 'email', status: 'status', statusReason: 'status_reason', notes: 'notes' };

export function updateUser(db, id, patch) {
  const sets = []; const args = [];
  for (const [k, col] of Object.entries(PATCH_COLS)) {
    if (k in patch) { sets.push(`${col} = ?`); args.push(patch[k]); }
  }
  if ('limits' in patch) { sets.push('limits = ?'); args.push(patch.limits == null ? null : JSON.stringify(patch.limits)); }
  if (!sets.length) return;
  db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
}

// Returns the id of another user holding gooId, or null.
const takenBy = (db, id, gooId) =>
  db.prepare('SELECT id FROM users WHERE goo_id = ? AND id != ?').get(gooId, id)?.id ?? null;

function requireUser(db, id) {
  const u = db.prepare('SELECT goo_id FROM users WHERE id = ?').get(id);
  if (!u) throw new Error('unknown user');
  return u;
}

export function setGooId(db, id, gooId, now = Date.now()) {
  const u = requireUser(db, id);
  const g = normGooId(gooId);
  if (!GO_ID_RE.test(g)) return 'invalid';
  if (u.goo_id) return 'locked';
  if (takenBy(db, id, g) != null) return 'taken';
  db.prepare('UPDATE users SET goo_id = ?, goo_id_locked_at = ? WHERE id = ?').run(g, now, id);
  return 'ok';
}

export function adminSetGooId(db, id, gooId, now = Date.now()) {
  requireUser(db, id);
  if (gooId == null) {
    db.prepare('UPDATE users SET goo_id = NULL, goo_id_locked_at = NULL WHERE id = ?').run(id);
    return 'ok';
  }
  const g = normGooId(gooId);
  if (!GO_ID_RE.test(g)) return 'invalid';
  if (takenBy(db, id, g) != null) return 'taken';
  db.prepare('UPDATE users SET goo_id = ?, goo_id_locked_at = ? WHERE id = ?').run(g, now, id);
  return 'ok';
}

export function touchUser(db, id, now) {
  db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(now, id);
}
