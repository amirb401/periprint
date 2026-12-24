// Event log and the per-minute Goo call counters.
import { tx } from '../db.js';

// `before` is an exclusive id cursor; results are newest first.

export function addEvent(db, { ts, userId = null, deviceId = null, type, source = null, field = null, value = null, detail = null, ip = null }) {
  db.prepare(`INSERT INTO events (ts, user_id, device_id, type, source, field, value, detail, ip)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(ts, userId, deviceId, type, source, field, value, detail == null ? null : JSON.stringify(detail), ip);
}

export function queryEvents(db, { userId, type, from, to, limit = 200, before } = {}) {
  const where = []; const args = [];
  if (userId != null) { where.push('user_id = ?'); args.push(userId); }
  if (type) { where.push('type = ?'); args.push(type); }
  if (from != null) { where.push('ts >= ?'); args.push(from); }
  if (to != null) { where.push('ts <= ?'); args.push(to); }
  if (before != null) { where.push('id < ?'); args.push(before); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM events ${w} ORDER BY id DESC LIMIT ?`).all(...args, limit);
}

export function purgeEvents(db, { now, eventDays, valueDays }) {
  const DAY = 86400000;
  return tx(db, () => {
    const deleted = Number(db.prepare('DELETE FROM events WHERE ts < ?').run(now - eventDays * DAY).changes);
    const cleared = Number(db.prepare('UPDATE events SET value = NULL WHERE value IS NOT NULL AND ts < ?')
      .run(now - valueDays * DAY).changes);
    return { deleted, cleared };
  });
}

export function bumpGooCalls(db, minute, { calls = 0, errors = 0, challenges = 0 } = {}) {
  minute = Math.floor(minute / 60000) * 60000;
  db.prepare(`INSERT INTO goo_calls (minute, calls, errors, challenges) VALUES (?, ?, ?, ?)
      ON CONFLICT(minute) DO UPDATE SET calls = calls + excluded.calls,
        errors = errors + excluded.errors, challenges = challenges + excluded.challenges`)
    .run(minute, calls, errors, challenges);
}

export function gooCallsSince(db, minute) {
  return db.prepare('SELECT * FROM goo_calls WHERE minute >= ? ORDER BY minute').all(minute);
}
