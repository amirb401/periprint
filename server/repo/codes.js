// Activation codes: 12 chars from a no-lookalike alphabet, stored without
// dashes, shown as XXXX-XXXX-XXXX. Single use.
import { randomInt } from 'node:crypto';
import { tx } from '../db.js';

const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

export const normalizeCode = (s) => String(s ?? '').toUpperCase().replace(/[\s-]/g, '');
const format = (c) => `${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8, 12)}`;
const random = () => Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

export function createCodes(db, { count = 1, channel = 'direct', note = '', userId = null, now = Date.now() } = {}) {
  const ins = db.prepare(
    'INSERT INTO activation_codes (code, user_id, channel, note, created_at) VALUES (?, ?, ?, ?, ?)');
  return tx(db, () => {
    const out = [];
    for (let i = 0; i < count; i++) {
      for (;;) {
        const c = random();
        try { ins.run(c, userId, channel, note, now); out.push(format(c)); break; } catch (e) {
          if (!/UNIQUE|PRIMARY KEY/i.test(String(e.message))) throw e; // clash: draw again
        }
      }
    }
    return out;
  });
}

export function getCode(db, code) {
  return db.prepare('SELECT * FROM activation_codes WHERE code = ?').get(normalizeCode(code)) ?? null;
}

// true when this call spent the code; false when it was already used or revoked (nothing is written).
export function useCode(db, code, deviceId, now) {
  return db.prepare(`UPDATE activation_codes SET used_at = ?, used_by_device_id = ?,
      user_id = COALESCE(user_id, (SELECT user_id FROM devices WHERE id = ?))
      WHERE code = ? AND used_at IS NULL AND revoked_at IS NULL`)
    .run(now, deviceId, deviceId, normalizeCode(code)).changes === 1;
}

// true when revoked now; false when already revoked or already used (nothing is written).
export function revokeCode(db, code, now) {
  return db.prepare('UPDATE activation_codes SET revoked_at = ? WHERE code = ? AND revoked_at IS NULL AND used_at IS NULL')
    .run(now, normalizeCode(code)).changes === 1;
}

const STATE_SQL = {
  unused: 'used_at IS NULL AND revoked_at IS NULL',
  used: 'used_at IS NOT NULL',
  revoked: 'revoked_at IS NOT NULL',
};

export function listCodes(db, { state, limit = 50, offset = 0 } = {}) {
  const w = Object.hasOwn(STATE_SQL, state) ? `WHERE ${STATE_SQL[state]}` : ''; // unknown state = no filter
  const total = db.prepare(`SELECT COUNT(*) AS n FROM activation_codes ${w}`).get().n;
  const rows = db.prepare(`SELECT * FROM activation_codes ${w} ORDER BY created_at DESC, code LIMIT ? OFFSET ?`)
    .all(limit, offset);
  return { rows, total };
}
