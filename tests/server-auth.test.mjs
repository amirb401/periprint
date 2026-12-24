import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import { openDb } from '../server/db.js';
import { AUTH_PREFIX, newNonce, verifySignature, activate, authenticate } from '../server/auth.js';
import { createUser, getUser, updateUser } from '../server/repo/users.js';
import { createCodes, getCode, revokeCode } from '../server/repo/codes.js';
import { addDevice, getDevice } from '../server/repo/devices.js';
import { queryEvents } from '../server/repo/events.js';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const subtle = globalThis.crypto.subtle;

async function makeKey() {
  const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = b64u(await subtle.exportKey('spki', kp.publicKey));
  const signNonce = async (nonce) => b64u(await subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(AUTH_PREFIX + nonce)));
  return { publicKey, signNonce };
}

async function act(db, key, code, extra = {}) {
  const nonce = newNonce();
  return activate(db, {
    code, publicKey: key.publicKey, name: 'Ann', email: 'ann@x.io', platform: 'iOS', nonce,
    sig: await key.signNonce(nonce), ip: '1.2.3.4', now: 1000, ...extra,
  });
}

const counts = (db) => ({
  users: db.prepare('SELECT COUNT(*) n FROM users').get().n,
  devices: db.prepare('SELECT COUNT(*) n FROM devices').get().n,
});

test('newNonce is 32 random bytes base64url', () => {
  const a = newNonce(); const b = newNonce();
  assert.notEqual(a, b);
  assert.equal(Buffer.from(a, 'base64url').length, 32);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
});

test('verifySignature: valid, wrong nonce, garbage, wrong key types', async () => {
  const k = await makeKey();
  assert.equal(verifySignature(k.publicKey, 'n1', await k.signNonce('n1')), true);
  assert.equal(verifySignature(k.publicKey, 'n2', await k.signNonce('n1')), false);
  assert.equal(verifySignature('!!', 'n1', 'zz'), false);
  assert.equal(verifySignature(null, 'n1', undefined), false);
  assert.equal(verifySignature(k.publicKey, 'n1', b64u(Buffer.alloc(63))), false);
  // RSA and Ed25519 with otherwise valid signatures are refused
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaSpki = b64u(rsa.publicKey.export({ type: 'spki', format: 'der' }));
  const rsaSig = b64u(nodeSign('sha256', Buffer.from(AUTH_PREFIX + 'n'), rsa.privateKey));
  assert.equal(verifySignature(rsaSpki, 'n', rsaSig), false);
  const ed = generateKeyPairSync('ed25519');
  const edSpki = b64u(ed.publicKey.export({ type: 'spki', format: 'der' }));
  const edSig = b64u(nodeSign(null, Buffer.from(AUTH_PREFIX + 'n'), ed.privateKey));
  assert.equal(verifySignature(edSpki, 'n', edSig), false);
  // other EC curves are refused (P-384's 96-byte signature is stopped by the length check, not the curve check)
  const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
  const p384Spki = b64u(p384.publicKey.export({ type: 'spki', format: 'der' }));
  const p384Sig = b64u(nodeSign('sha256', Buffer.from(AUTH_PREFIX + 'n'), { key: p384.privateKey, dsaEncoding: 'ieee-p1363' }));
  assert.equal(verifySignature(p384Spki, 'n', p384Sig), false);
  // secp256k1: a valid 64-byte signature, so only the curve check can refuse it
  const k1 = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  const k1Spki = b64u(k1.publicKey.export({ type: 'spki', format: 'der' }));
  const k1Sig = nodeSign('sha256', Buffer.from(AUTH_PREFIX + 'n'), { key: k1.privateKey, dsaEncoding: 'ieee-p1363' });
  assert.equal(k1Sig.length, 64);
  assert.equal(verifySignature(k1Spki, 'n', b64u(k1Sig)), false);
  // canonical base64url only
  assert.equal(verifySignature('!' + k.publicKey, 'n1', await k.signNonce('n1')), false);
  assert.equal(verifySignature(k.publicKey + '!', 'n1', await k.signNonce('n1')), false);
  assert.equal(verifySignature(k.publicKey, 'n1', `${await k.signNonce('n1')}==`), false);
  assert.equal(verifySignature(k.publicKey, 'n1', `!${await k.signNonce('n1')}`), false);
});

test('activate ok: user + device exist, code used, activated event', async () => {
  const db = openDb(); const k = await makeKey();
  const [code] = createCodes(db, { channel: 'appstore', now: 1 });
  const r = await act(db, k, code, { platform: 'x'.repeat(500) });
  assert.equal(r.ok, true);
  const u = getUser(db, r.userId);
  assert.equal(u.name, 'Ann'); assert.equal(u.email, 'ann@x.io'); assert.equal(u.channel, 'appstore');
  const d = getDevice(db, r.deviceId);
  assert.equal(d.user_id, r.userId); assert.equal(d.public_key, k.publicKey); assert.equal(d.platform.length, 200);
  const c = getCode(db, code);
  assert.equal(c.used_by_device_id, r.deviceId); assert.equal(c.user_id, r.userId);
  const ev = queryEvents(db, { userId: r.userId, type: 'activated' });
  assert.equal(ev.length, 1); assert.equal(ev[0].device_id, r.deviceId); assert.equal(ev[0].ip, '1.2.3.4');
});

test('activate: reused code -> code_used, code_reuse event persists', async () => {
  const db = openDb(); const k1 = await makeKey(); const k2 = await makeKey();
  const [code] = createCodes(db, { now: 1 });
  const first = await act(db, k1, code);
  const r = await act(db, k2, code, { ip: '9.9.9.9' });
  assert.deepEqual(r, { ok: false, reason: 'code_used' });
  const ev = queryEvents(db, { userId: first.userId, type: 'code_reuse' });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].device_id, null); assert.equal(ev[0].ip, '9.9.9.9');
  assert.equal(ev[0].source, null); assert.equal(ev[0].field, null);
  assert.equal(counts(db).devices, 1);
});

test('activate: bad signature, bad code, revoked code', async () => {
  const db = openDb(); const k = await makeKey();
  const [code, code2] = createCodes(db, { count: 2, now: 1 });
  let r = await act(db, k, code, { sig: await k.signNonce('other') });
  assert.deepEqual(r, { ok: false, reason: 'bad_signature' });
  assert.equal(getCode(db, code).used_at, null);
  r = await act(db, k, 'ZZZZ-ZZZZ-ZZZZ');
  assert.deepEqual(r, { ok: false, reason: 'bad_code' });
  assert.deepEqual(await act(db, k, 12345), { ok: false, reason: 'bad_input' });
  revokeCode(db, code2, 5);
  r = await act(db, k, code2);
  assert.deepEqual(r, { ok: false, reason: 'code_revoked' });
  assert.deepEqual(counts(db), { users: 0, devices: 0 });
});

test('activate: bad_input for missing/long/non-string name or email; nothing written', async () => {
  const db = openDb(); const k = await makeKey();
  const [code] = createCodes(db, { now: 1 });
  for (const extra of [{ name: '  ' }, { email: '' }, { name: 'x'.repeat(101) }, { email: 'e'.repeat(201) },
    { name: 5 }, { email: {} }, { name: undefined }]) {
    assert.deepEqual(await act(db, k, code, extra), { ok: false, reason: 'bad_input' }, JSON.stringify(extra));
  }
  assert.deepEqual(counts(db), { users: 0, devices: 0 });
  assert.equal(getCode(db, code).used_at, null);
  const r = await act(db, k, code, { name: '  Bo  ', email: ' bo@x.io ' });
  assert.equal(r.ok, true);
  assert.equal(getUser(db, r.userId).name, 'Bo'); assert.equal(getUser(db, r.userId).email, 'bo@x.io');
});

test('activate: code with a user keeps the user, updates name/email, revokes old device', async () => {
  const db = openDb(); const k1 = await makeKey(); const k2 = await makeKey();
  const [c1] = createCodes(db, { now: 1 });
  const first = await act(db, k1, c1);
  const [c2] = createCodes(db, { userId: first.userId, now: 2 });
  assert.deepEqual(await act(db, k2, c2, { name: 'y'.repeat(101) }), { ok: false, reason: 'bad_input' });
  const r = await act(db, k2, c2, { name: undefined, email: undefined });
  assert.equal(r.ok, true); assert.equal(r.userId, first.userId);
  assert.equal(getUser(db, r.userId).name, 'Ann');
  assert.notEqual(getDevice(db, first.deviceId).revoked_at, null);
  const [c3] = createCodes(db, { userId: first.userId, now: 3 });
  const r3 = await act(db, k2, c3, { name: 'New', email: 'new@x.io' });
  assert.equal(getUser(db, r3.userId).name, 'New'); assert.equal(getUser(db, r3.userId).email, 'new@x.io');
  // first device can no longer authenticate
  const nonce = newNonce();
  const a = authenticate(db, { deviceId: first.deviceId, nonce, sig: await k1.signNonce(nonce), now: 5, ip: 'i' });
  assert.deepEqual(a, { ok: false, reason: 'device_revoked' });
});

test('activate: revoked user -> goo_user_revoked, nothing written, code unused', async () => {
  const db = openDb(); const k = await makeKey();
  const uid = createUser(db, { name: 'R', email: 'r@x', now: 1 });
  updateUser(db, uid, { status: 'revoked', statusReason: 'abuse' });
  const [code] = createCodes(db, { userId: uid, now: 1 });
  const r = await act(db, k, code);
  assert.deepEqual(r, { ok: false, reason: 'goo_user_revoked' });
  assert.equal(counts(db).devices, 0);
  assert.equal(getCode(db, code).used_at, null);
  assert.equal(queryEvents(db, { userId: uid, type: 'activated' }).length, 0);
  assert.equal(getUser(db, uid).name, 'R'); assert.equal(getUser(db, uid).email, 'r@x');
});

test('activate: a write failing mid-way (useCode lost a race) rolls everything back', async () => {
  const db = openDb(); const k = await makeKey();
  const [code] = createCodes(db, { now: 1 });
  // simulate the race: a trigger spends the code when the device row is inserted
  db.exec(`CREATE TRIGGER race AFTER INSERT ON devices BEGIN
    UPDATE activation_codes SET used_at = 1 WHERE used_at IS NULL; END`);
  await assert.rejects(() => act(db, k, code), /could not be spent/);
  assert.equal(getCode(db, code).used_at, null);
  assert.deepEqual(counts(db), { users: 0, devices: 0 });
  assert.equal(queryEvents(db, { type: 'activated' }).length, 0);
});

test('authenticate: ok, logs nothing', async () => {
  const db = openDb(); const k = await makeKey();
  const [code] = createCodes(db, { now: 1 });
  const { userId, deviceId } = await act(db, k, code);
  const nonce = newNonce();
  const r = authenticate(db, { deviceId, nonce, sig: await k.signNonce(nonce), now: 9, ip: '1.1.1.1' });
  assert.equal(r.ok, true); assert.equal(r.user.id, userId); assert.equal(r.device.id, deviceId);
  assert.equal(queryEvents(db, { type: 'auth_fail' }).length, 0);
});

test('authenticate: bad signature, suspended, revoked user log auth_fail', async () => {
  const db = openDb(); const k = await makeKey();
  const [code] = createCodes(db, { now: 1 });
  const { userId, deviceId } = await act(db, k, code);
  const nonce = newNonce(); const sig = await k.signNonce(nonce);
  let r = authenticate(db, { deviceId, nonce: newNonce(), sig, now: 9, ip: 'ip1' });
  assert.deepEqual(r, { ok: false, reason: 'bad_signature' });
  updateUser(db, userId, { status: 'suspended', statusReason: 'late' });
  r = authenticate(db, { deviceId, nonce, sig, now: 9, ip: 'ip1' });
  assert.deepEqual(r, { ok: false, reason: 'suspended', detail: 'late' });
  updateUser(db, userId, { status: 'revoked', statusReason: 'gone' });
  r = authenticate(db, { deviceId, nonce, sig, now: 9, ip: 'ip1' });
  assert.deepEqual(r, { ok: false, reason: 'revoked', detail: 'gone' });
  const ev = queryEvents(db, { userId, type: 'auth_fail' });
  assert.equal(ev.length, 3);
  assert.deepEqual(ev.map((e) => JSON.parse(e.detail).reason).sort(), ['bad_signature', 'revoked', 'suspended']);
  assert.ok(ev.every((e) => e.device_id === deviceId && e.ip === 'ip1'));
});

test('authenticate: unknown and non-integer device ids never throw', async () => {
  const db = openDb(); const k = await makeKey();
  const nonce = newNonce(); const sig = await k.signNonce(nonce);
  assert.deepEqual(authenticate(db, { deviceId: 4242, nonce, sig, now: 1, ip: 'i' }), { ok: false, reason: 'unknown_device' });
  for (const bad of ['abc', {}, null, undefined, -1, 0, 1.5, 2 ** 60, '1']) {
    assert.deepEqual(authenticate(db, { deviceId: bad, nonce, sig, now: 1, ip: 'i' }), { ok: false, reason: 'unknown_device' });
  }
  const ev = queryEvents(db, { type: 'auth_fail' });
  assert.equal(ev.length, 10);
  assert.ok(ev.every((e) => e.user_id === null && JSON.parse(e.detail).reason === 'unknown_device'));
  assert.equal(ev.find((e) => e.device_id === 4242) !== undefined, true);
  assert.equal(ev.filter((e) => e.device_id === null).length, 7);
});

test('authenticate: revoked device logs auth_fail with user and device', async () => {
  const db = openDb(); const k = await makeKey();
  const uid = createUser(db, { name: 'A', email: 'a@x', now: 1 });
  const d1 = addDevice(db, { userId: uid, publicKey: k.publicKey, platform: 'p', now: 1 });
  addDevice(db, { userId: uid, publicKey: k.publicKey, platform: 'p', now: 2 });
  const nonce = newNonce();
  const r = authenticate(db, { deviceId: d1, nonce, sig: await k.signNonce(nonce), now: 3, ip: 'i' });
  assert.deepEqual(r, { ok: false, reason: 'device_revoked' });
  const ev = queryEvents(db, { type: 'auth_fail' });
  assert.equal(ev.length, 1); assert.equal(JSON.parse(ev[0].detail).reason, 'device_revoked');
  assert.equal(ev[0].user_id, uid); assert.equal(ev[0].device_id, d1);
});

test('activate: non-string publicKey or sig -> bad_signature, no throw', async () => {
  const db = openDb(); const k = await makeKey();
  const [code] = createCodes(db, { now: 1 });
  for (const extra of [{ publicKey: 5 }, { publicKey: {} }, { sig: 5 }, { sig: null }]) {
    assert.deepEqual(await act(db, k, code, extra), { ok: false, reason: 'bad_signature' });
  }
  assert.equal(getCode(db, code).used_at, null);
});

test('authenticate: non-string nonce -> bad_signature and auth_fail logged', async () => {
  const db = openDb(); const k = await makeKey();
  const [code] = createCodes(db, { now: 1 });
  const { userId, deviceId } = await act(db, k, code);
  const r = authenticate(db, { deviceId, nonce: 123, sig: await k.signNonce('x'), now: 9, ip: 'i' });
  assert.deepEqual(r, { ok: false, reason: 'bad_signature' });
  const ev = queryEvents(db, { userId, type: 'auth_fail' });
  assert.equal(ev.length, 1); assert.equal(JSON.parse(ev[0].detail).reason, 'bad_signature');
});

test('activate: suspended user may activate; authenticate then reports suspended', async () => {
  const db = openDb(); const k = await makeKey();
  const uid = createUser(db, { name: 'S', email: 's@x', now: 1 });
  updateUser(db, uid, { status: 'suspended', statusReason: 'hold' });
  const [code] = createCodes(db, { userId: uid, now: 1 });
  const r = await act(db, k, code, { name: undefined, email: undefined });
  assert.equal(r.ok, true);
  const nonce = newNonce();
  const a = authenticate(db, { deviceId: r.deviceId, nonce, sig: await k.signNonce(nonce), now: 5, ip: 'i' });
  assert.deepEqual(a, { ok: false, reason: 'suspended', detail: 'hold' });
});

test('activate: code typed lowercase with spaces works', async () => {
  const db = openDb(); const k = await makeKey();
  const [code] = createCodes(db, { now: 1 });
  const typed = code.toLowerCase().replaceAll('-', ' ');
  assert.equal((await act(db, k, typed)).ok, true);
});

test('activate: refusal order — code problems win over a malformed name', async () => {
  const db = openDb(); const k = await makeKey();
  const [rev, used] = createCodes(db, { count: 2, now: 1 });
  revokeCode(db, rev, 2);
  assert.deepEqual(await act(db, k, rev, { name: 5 }), { ok: false, reason: 'code_revoked' });
  assert.deepEqual(await act(db, k, 'ZZZZ-ZZZZ-ZZZZ', { name: 5 }), { ok: false, reason: 'bad_code' });
  const first = await act(db, k, used);
  assert.equal(first.ok, true);
  assert.deepEqual(await act(db, await makeKey(), used, { name: 5 }), { ok: false, reason: 'code_used' });
  assert.equal(queryEvents(db, { userId: first.userId, type: 'code_reuse' }).length, 1);
});

test('authenticate: revoked device with junk signature -> bad_signature (no probing)', async () => {
  const db = openDb(); const k = await makeKey();
  const uid = createUser(db, { name: 'A', email: 'a@x', now: 1 });
  const d1 = addDevice(db, { userId: uid, publicKey: k.publicKey, platform: 'p', now: 1 });
  addDevice(db, { userId: uid, publicKey: k.publicKey, platform: 'p', now: 2 });
  const r = authenticate(db, { deviceId: d1, nonce: newNonce(), sig: 'junk', now: 3, ip: 'i' });
  assert.deepEqual(r, { ok: false, reason: 'bad_signature' });
  const ev = queryEvents(db, { type: 'auth_fail' });
  assert.equal(ev.length, 1); assert.equal(JSON.parse(ev[0].detail).reason, 'bad_signature');
});

test('activate: junk-prefixed key -> bad_signature, nothing stored', async () => {
  const db = openDb(); const k = await makeKey();
  const [code] = createCodes(db, { now: 1 });
  const r = await act(db, k, code, { publicKey: '!' + k.publicKey });
  assert.deepEqual(r, { ok: false, reason: 'bad_signature' });
  assert.deepEqual(counts(db), { users: 0, devices: 0 });
});

test('activate: non-string platform is stored as null', async () => {
  const db = openDb(); const k = await makeKey();
  const [code] = createCodes(db, { now: 1 });
  const r = await act(db, k, code, { platform: { a: 1 } });
  assert.equal(r.ok, true);
  assert.equal(getDevice(db, r.deviceId).platform, null);
});

test('authenticate: device whose user row is missing -> unknown_device, no throw', async () => {
  const db = openDb(); const k = await makeKey();
  const [code] = createCodes(db, { now: 1 });
  const { userId, deviceId } = await act(db, k, code);
  db.exec('PRAGMA foreign_keys=OFF');
  db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  const nonce = newNonce();
  const r = authenticate(db, { deviceId, nonce, sig: await k.signNonce(nonce), now: 9, ip: 'i' });
  assert.deepEqual(r, { ok: false, reason: 'unknown_device' });
  const ev = queryEvents(db, { type: 'auth_fail' });
  assert.equal(ev.length, 1); assert.equal(ev[0].device_id, deviceId);
});
