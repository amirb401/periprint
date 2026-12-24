// Activation and device-signature auth. A phone proves it holds its ECDSA P-256 key by signing
// `periprint-auth:<nonce>`; pure functions over the DB, never throw on hostile input.
import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { tx } from './db.js';
import { createUser, getUser, updateUser } from './repo/users.js';
import { getCode, useCode } from './repo/codes.js';
import { addDevice, getDevice } from './repo/devices.js';
import { addEvent } from './repo/events.js';

export const AUTH_PREFIX = 'periprint-auth:';
const MAX_NAME = 100;
const MAX_EMAIL = 200;
const MAX_PLATFORM = 200;

export const newNonce = () => randomBytes(32).toString('base64url');

export function verifySignature(publicKeySpkiB64u, nonce, sigB64u) {
  try {
    if (typeof publicKeySpkiB64u !== 'string' || typeof nonce !== 'string' || typeof sigB64u !== 'string') return false;
    const sig = Buffer.from(sigB64u, 'base64url');
    const der = Buffer.from(publicKeySpkiB64u, 'base64url');
    // canonical input only: decoding silently skips junk characters
    if (sig.toString('base64url') !== sigB64u || der.toString('base64url') !== publicKeySpkiB64u) return false;
    if (sig.length !== 64) return false;
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return false;
    return verify('sha256', Buffer.from(AUTH_PREFIX + nonce, 'utf8'),
      { key, dsaEncoding: 'ieee-p1363' }, sig) === true;
  } catch {
    return false;
  }
}

const fail = (reason) => ({ ok: false, reason });
const given = (v) => v !== undefined && v !== null;

// Returns the trimmed string, '' when blank, or null when not a string.
const clean = (v) => (typeof v === 'string' ? v.trim() : null);

export function activate(db, { code, publicKey, name, email, platform, nonce, sig, ip, now }) {
  if (!verifySignature(publicKey, nonce, sig)) return fail('bad_signature');
  if (typeof code !== 'string') return fail('bad_input');

  // Reads and refusals run inside the transaction so status can't change before the write.
  // A refusal returns normally (commits only what was logged); once writes start, failures throw.
  return tx(db, () => {
    const row = getCode(db, code);
    if (!row) return fail('bad_code');
    if (row.revoked_at != null) return fail('code_revoked');
    if (row.used_at != null) {
      addEvent(db, { ts: now, userId: row.user_id, type: 'code_reuse', ip }); // committed though refused
      return fail('code_used');
    }

    if ((given(name) && typeof name !== 'string') || (given(email) && typeof email !== 'string')) return fail('bad_input');
    const n = clean(name) ?? '';
    const e = clean(email) ?? '';
    if (n.length > MAX_NAME || e.length > MAX_EMAIL) return fail('bad_input');
    const user = row.user_id == null ? null : getUser(db, row.user_id);
    if (!user && (!n || !e)) return fail('bad_input');
    if (user?.status === 'revoked') return fail('goo_user_revoked');

    const plat = typeof platform === 'string' ? platform.slice(0, MAX_PLATFORM) : null;
    let userId;
    if (user) {
      userId = user.id;
      const patch = {};
      if (n) patch.name = n;
      if (e) patch.email = e;
      updateUser(db, userId, patch);
    } else {
      userId = createUser(db, { name: n, email: e, channel: row.channel, now });
    }
    const deviceId = addDevice(db, { userId, publicKey, platform: plat, now });
    if (!useCode(db, code, deviceId, now)) throw new Error('activation code could not be spent'); // lost a race: roll back
    addEvent(db, { ts: now, userId, deviceId, type: 'activated', ip });
    return { ok: true, userId, deviceId };
  });
}

export function authenticate(db, { deviceId, nonce, sig, now, ip }) {
  const log = (reason, userId = null, devId = null) =>
    addEvent(db, { ts: now, userId, deviceId: devId, type: 'auth_fail', detail: { reason }, ip });

  if (!Number.isSafeInteger(deviceId) || deviceId <= 0) {
    log('unknown_device', null, Number.isSafeInteger(deviceId) ? deviceId : null);
    return fail('unknown_device');
  }
  const device = getDevice(db, deviceId);
  if (!device) { log('unknown_device', null, deviceId); return fail('unknown_device'); }
  // signature first, so junk can't probe which devices are revoked
  if (!verifySignature(device.public_key, nonce, sig)) { log('bad_signature', device.user_id, device.id); return fail('bad_signature'); }
  if (device.revoked_at != null) { log('device_revoked', device.user_id, device.id); return fail('device_revoked'); }
  const user = getUser(db, device.user_id);
  if (!user) { log('unknown_device', null, device.id); return fail('unknown_device'); }
  if (user.status !== 'active') {
    log(user.status, user.id, device.id);
    return { ok: false, reason: user.status, detail: user.status_reason };
  }
  return { ok: true, user, device };
}
