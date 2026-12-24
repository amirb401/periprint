// Devices: one live (non-revoked) device per user, enforced by a partial unique index.
import { tx } from '../db.js';

export function addDevice(db, { userId, publicKey, platform, now }) {
  return tx(db, () => {
    db.prepare('UPDATE devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, userId);
    return Number(db.prepare('INSERT INTO devices (user_id, public_key, platform, created_at) VALUES (?, ?, ?, ?)')
      .run(userId, publicKey, platform ?? null, now).lastInsertRowid);
  });
}

export function getDevice(db, id) {
  return db.prepare('SELECT * FROM devices WHERE id = ?').get(id) ?? null;
}

export function revokeDevices(db, userId, now) {
  db.prepare('UPDATE devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, userId);
}

export function touchDevice(db, id, { now, ip }) {
  db.prepare('UPDATE devices SET last_seen_at = ?, last_ip = ? WHERE id = ?').run(now, ip ?? null, id);
}
