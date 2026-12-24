import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { openDb, tx } from '../server/db.js';
import {
  createUser, getUser, listUsers, updateUser, setGooId, adminSetGooId, touchUser, findUserByGooId,
} from '../server/repo/users.js';
import {
  createCodes, normalizeCode, getCode, useCode, revokeCode, listCodes,
} from '../server/repo/codes.js';
import { addDevice, getDevice, revokeDevices, touchDevice } from '../server/repo/devices.js';
import {
  addEvent, queryEvents, purgeEvents, bumpGooCalls, gooCallsSince,
} from '../server/repo/events.js';
import { readSettings, writeSettings } from '../server/repo/settings.js';
import {
  getAdmin, createAdmin, createAdminSession, getAdminSession, deleteAdminSession, addAudit, listAudit,
} from '../server/repo/admin.js';

const DAY = 86400000;

test('openDb sets user_version and foreign keys', () => {
  const db = openDb();
  assert.ok(db.prepare('PRAGMA user_version').get().user_version >= 1);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
});

test('setGooId: trims, sets once, refuses taken/invalid/locked', () => {
  const db = openDb(); const a = createUser(db, { name: 'A', email: 'a@x' }); const b = createUser(db, { name: 'B', email: 'b@x' });
  assert.equal(setGooId(db, a, '  99999 '), 'ok');
  assert.equal(getUser(db, a).goo_id, '99999');
  assert.equal(setGooId(db, a, '12'), 'locked');
  assert.equal(setGooId(db, b, '99999'), 'taken');
  assert.equal(setGooId(db, b, 'bad id!'), 'invalid');
  assert.equal(getUser(db, b).goo_id, null);
  assert.equal(adminSetGooId(db, a, null), 'ok');
  assert.equal(setGooId(db, b, '99999'), 'ok');
});

test('goo id lock stamps, admin clear unlocks, refusals write nothing, findUserByGooId', () => {
  const db = openDb(); const a = createUser(db, { name: 'A', email: 'a@x' }); const b = createUser(db, { name: 'B', email: 'b@x' });
  assert.equal(setGooId(db, a, 'abc', 500), 'ok');
  assert.equal(getUser(db, a).goo_id_locked_at, 500);
  assert.equal(findUserByGooId(db, ' abc ').id, a);
  assert.equal(findUserByGooId(db, 'nope'), null);
  assert.equal(adminSetGooId(db, b, 'abc', 600), 'taken');
  assert.equal(adminSetGooId(db, b, 'x y', 600), 'invalid');
  assert.equal(getUser(db, b).goo_id, null);
  assert.equal(getUser(db, b).goo_id_locked_at, null);
  assert.equal(adminSetGooId(db, b, 'zzz', 700), 'ok');
  assert.equal(getUser(db, b).goo_id_locked_at, 700);
  assert.equal(adminSetGooId(db, a, null), 'ok');
  assert.equal(getUser(db, a).goo_id, null);
  assert.equal(getUser(db, a).goo_id_locked_at, null);
});

test('users: create, get with parsed limits, update, list/search, touch', () => {
  const db = openDb();
  const a = createUser(db, { name: 'Alice', email: 'al@x.com', channel: 'appstore' });
  const b = createUser(db, { name: 'Bob', email: 'bob@y.com' });
  const u = getUser(db, a);
  assert.equal(u.channel, 'appstore'); assert.equal(u.status, 'active'); assert.equal(u.limits, null);
  assert.equal(getUser(db, 999), null);
  updateUser(db, a, { status: 'suspended', statusReason: 'spam', notes: 'n', limits: { maxWatches: 3 }, name: 'Al' });
  const u2 = getUser(db, a);
  assert.deepEqual(u2.limits, { maxWatches: 3 });
  assert.equal(u2.status, 'suspended'); assert.equal(u2.status_reason, 'spam'); assert.equal(u2.name, 'Al');
  setGooId(db, b, 'bobgoo');
  assert.equal(listUsers(db, {}).total, 2);
  assert.deepEqual(listUsers(db, { q: 'bobgoo' }).rows.map((r) => r.id), [b]);
  assert.deepEqual(listUsers(db, { q: 'al@x' }).rows.map((r) => r.id), [a]);
  assert.deepEqual(listUsers(db, { status: 'suspended' }).rows.map((r) => r.id), [a]);
  assert.equal(listUsers(db, { limit: 1, offset: 1 }).rows.length, 1);
  assert.equal(listUsers(db, { limit: 1 }).total, 2);
  touchUser(db, a, 1234);
  assert.equal(getUser(db, a).last_seen_at, 1234);
  updateUser(db, a, { limits: null });
  assert.equal(getUser(db, a).limits, null);
});

test('codes are 14 chars formatted, single-use, normalised on lookup', () => {
  const db = openDb(); const [c] = createCodes(db, { now: 1 });
  assert.match(c, /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
  assert.equal(c.length, 14);
  assert.ok(getCode(db, c.toLowerCase().replace(/-/g, ' ')));
  assert.equal(normalizeCode(' ab-cd ef '), 'ABCDEF');
  assert.equal(getCode(db, 'NOPE-NOPE-NOPE'), null);
});

test('codes: use fills user from device, revoke, list by state', () => {
  const db = openDb();
  const uid = createUser(db, { name: 'A', email: 'a@x' });
  const dev = addDevice(db, { userId: uid, publicKey: 'k', platform: 'p', now: 10 });
  const [c1, c2, c3] = createCodes(db, { count: 3, channel: 'appstore', note: 'n', now: 5 });
  assert.equal(new Set([c1, c2, c3]).size, 3);
  assert.equal(getCode(db, c1).channel, 'appstore');
  assert.equal(getCode(db, c1).note, 'n');
  useCode(db, c1, dev, 20);
  const used = getCode(db, c1);
  assert.equal(used.used_at, 20); assert.equal(used.used_by_device_id, dev); assert.equal(used.user_id, uid);
  revokeCode(db, c2, 30);
  assert.equal(getCode(db, c2).revoked_at, 30);
  assert.deepEqual(listCodes(db, { state: 'unused' }).rows.map((r) => r.code), [c3.replace(/-/g, '')]);
  assert.equal(listCodes(db, { state: 'used' }).total, 1);
  assert.equal(listCodes(db, { state: 'revoked' }).total, 1);
  assert.equal(listCodes(db, {}).total, 3);
  const [pre] = createCodes(db, { userId: uid, now: 6 });
  assert.equal(getCode(db, pre).user_id, uid);
});

test('useCode is single use: second use and revoked codes return false, evidence kept', () => {
  const db = openDb();
  const u = createUser(db, { name: 'A', email: 'a@x' });
  const d1 = addDevice(db, { userId: u, publicKey: 'k1', platform: 'p', now: 1 });
  const [c, r] = createCodes(db, { count: 2, now: 1 });
  assert.equal(useCode(db, c, d1, 10), true);
  const d2 = addDevice(db, { userId: u, publicKey: 'k2', platform: 'p', now: 11 });
  assert.equal(useCode(db, c, d2, 20), false);
  assert.equal(getCode(db, c).used_at, 10);
  assert.equal(getCode(db, c).used_by_device_id, d1);
  revokeCode(db, r, 15);
  assert.equal(useCode(db, r, d2, 30), false);
  assert.equal(getCode(db, r).used_at, null);
});

test('useCode keeps a pre-set user_id', () => {
  const db = openDb();
  const owner = createUser(db, { name: 'Owner', email: 'o@x' });
  const other = createUser(db, { name: 'Other', email: 'p@x' });
  const dev = addDevice(db, { userId: other, publicKey: 'k', platform: 'p', now: 1 });
  const [c] = createCodes(db, { userId: owner, now: 1 });
  assert.equal(useCode(db, c, dev, 5), true);
  assert.equal(getCode(db, c).user_id, owner);
});

test('devices: a second live row for one user violates the partial unique index', () => {
  const db = openDb();
  const u = createUser(db, { name: 'A', email: 'a@x' });
  const ins = () => db.prepare('INSERT INTO devices (user_id, public_key, created_at) VALUES (?, ?, ?)').run(u, 'k', 1);
  ins();
  assert.throws(ins, /UNIQUE/);
});

test('updateUser with an empty patch is a no-op', () => {
  const db = openDb();
  const u = createUser(db, { name: 'A', email: 'a@x' });
  const before = getUser(db, u);
  updateUser(db, u, {});
  assert.deepEqual(getUser(db, u), before);
});

test('addDevice revokes the user’s previous device', () => {
  const db = openDb();
  const u = createUser(db, { name: 'A', email: 'a@x' });
  const other = createUser(db, { name: 'B', email: 'b@x' });
  const d0 = addDevice(db, { userId: other, publicKey: 'ko', platform: 'p', now: 5 });
  const d1 = addDevice(db, { userId: u, publicKey: 'k1', platform: 'ios', now: 10 });
  const d2 = addDevice(db, { userId: u, publicKey: 'k2', platform: 'ios', now: 20 });
  assert.equal(getDevice(db, d1).revoked_at, 20);
  assert.equal(getDevice(db, d2).revoked_at, null);
  assert.equal(getDevice(db, d0).revoked_at, null);
  assert.equal(getDevice(db, d2).public_key, 'k2');
  assert.equal(getDevice(db, 999), null);
  touchDevice(db, d2, { now: 77, ip: '1.2.3.4' });
  assert.equal(getDevice(db, d2).last_seen_at, 77); assert.equal(getDevice(db, d2).last_ip, '1.2.3.4');
  revokeDevices(db, u, 90);
  assert.equal(getDevice(db, d2).revoked_at, 90);
  assert.equal(getDevice(db, d1).revoked_at, 20); // already revoked stays as it was
  assert.equal(getDevice(db, d0).revoked_at, null);
});

test('events: add/query filters, newest first, before cursor', () => {
  const db = openDb();
  const u = createUser(db, { name: 'A', email: 'a@x' });
  for (let i = 1; i <= 5; i++) addEvent(db, { ts: i * 100, userId: u, type: i % 2 ? 'fired' : 'armed', value: 'v' + i, detail: { i } });
  addEvent(db, { ts: 999, userId: null, type: 'admin' });
  const all = queryEvents(db, {});
  assert.equal(all.length, 6); assert.equal(all[0].type, 'admin');
  assert.ok(all[0].id > all[1].id);
  assert.deepEqual(queryEvents(db, { userId: u, type: 'fired' }).map((r) => r.ts), [500, 300, 100]);
  assert.deepEqual(queryEvents(db, { userId: u, from: 200, to: 400 }).map((r) => r.ts), [400, 300, 200]);
  assert.equal(queryEvents(db, { limit: 2 }).length, 2);
  const page1 = queryEvents(db, { limit: 2 });
  const page2 = queryEvents(db, { limit: 2, before: page1[1].id });
  assert.ok(page2[0].id < page1[1].id);
  assert.deepEqual(page2.map((r) => r.ts), [400, 300]);
});

test('purgeEvents deletes old events and clears old values only', () => {
  const db = openDb();
  const now = 1000 * DAY;
  const u = createUser(db, { name: 'A', email: 'a@x' });
  addEvent(db, { ts: now - 91 * DAY, userId: u, type: 'fired', value: 'old' });
  addEvent(db, { ts: now - 31 * DAY, userId: u, type: 'fired', value: 'mid' });
  addEvent(db, { ts: now - 1 * DAY, userId: u, type: 'fired', value: 'new' });
  const r = purgeEvents(db, { now, eventDays: 90, valueDays: 30 });
  assert.deepEqual(r, { deleted: 1, cleared: 1 });
  const rows = queryEvents(db, {}).reverse();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].value, null);
  assert.equal(rows[1].value, 'new');
});

test('bumpGooCalls adds within the same minute', () => {
  const db = openDb();
  const m = Math.floor(5_000_000 / 60000) * 60000;
  bumpGooCalls(db, m, { calls: 2, errors: 1 });
  bumpGooCalls(db, m, { calls: 3, challenges: 1 });
  bumpGooCalls(db, m + 60000, { calls: 1 });
  const rows = gooCallsSince(db, m);
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].minute, rows[0].calls, rows[0].errors, rows[0].challenges], [m, 5, 1, 1]);
  assert.equal(rows[1].calls, 1);
  assert.equal(gooCallsSince(db, m + 60000).length, 1);
  bumpGooCalls(db, m + 120000 + 17, { calls: 1 });
  bumpGooCalls(db, m + 120000 + 59999, { calls: 2 });
  const r2 = gooCallsSince(db, m + 120000);
  assert.equal(r2.length, 1); assert.equal(r2[0].minute, m + 120000); assert.equal(r2[0].calls, 3);
});

test('settings: raw stored keys, patch merges', () => {
  const db = openDb();
  assert.deepEqual(readSettings(db), {});
  writeSettings(db, { pollMs: 2000, killSwitch: true });
  writeSettings(db, { pollMs: 1500 });
  assert.deepEqual(readSettings(db), { pollMs: 1500, killSwitch: true });
});

test('admin: single admin, sessions, audit', () => {
  const db = openDb();
  assert.equal(getAdmin(db), null);
  assert.equal(createAdmin(db, { username: 'root', passwordHash: 'h', totpSecret: 't', now: 1 }), true);
  assert.equal(createAdmin(db, { username: 'two', passwordHash: 'h', totpSecret: 't', now: 2 }), false);
  assert.equal(getAdmin(db).username, 'root');
  createAdminSession(db, { tokenHash: 'th', expiresAt: 100, ip: '1.1.1.1', now: 1 });
  assert.equal(getAdminSession(db, 'th').expires_at, 100);
  deleteAdminSession(db, 'th');
  assert.equal(getAdminSession(db, 'th'), null);
  addAudit(db, { ts: 1, action: 'a1', target: 't', before: { x: 1 }, after: { x: 2 }, ip: 'i' });
  addAudit(db, { ts: 2, action: 'a2' });
  addAudit(db, { ts: 3, action: 'a3' });
  const rows = listAudit(db, { limit: 2 });
  assert.deepEqual(rows.map((r) => r.action), ['a3', 'a2']);
  assert.deepEqual(listAudit(db, { limit: 5, before: rows[1].id }).map((r) => r.action), ['a1']);
  assert.equal(listAudit(db, { limit: 5 })[2].before, '{"x":1}');
});

test('tx() is re-entrant: nested repo writes commit with the outer transaction', () => {
  const db = openDb();
  const u = createUser(db, { name: 'A', email: 'a@x' });
  const id = tx(db, () => {
    const d = addDevice(db, { userId: u, publicKey: 'k', platform: 'p', now: 1 });
    addEvent(db, { ts: 1, userId: u, type: 'activated' });
    return d;
  });
  assert.equal(getDevice(db, id).revoked_at, null);
  assert.equal(queryEvents(db, {}).length, 1);
  assert.equal(db.isTransaction, false);
});

test('tx() rollback undoes nested writes, and a fresh tx() works afterwards', () => {
  const db = openDb();
  const u = createUser(db, { name: 'A', email: 'a@x' });
  assert.throws(() => tx(db, () => {
    addDevice(db, { userId: u, publicKey: 'k', platform: 'p', now: 1 });
    addEvent(db, { ts: 1, userId: u, type: 'activated' });
    throw new Error('boom');
  }), /boom/);
  assert.equal(db.isTransaction, false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM devices').get().n, 0);
  assert.equal(queryEvents(db, {}).length, 0);
  const d = tx(db, () => addDevice(db, { userId: u, publicKey: 'k2', platform: 'p', now: 2 }));
  assert.equal(getDevice(db, d).public_key, 'k2');
});

test('createAdmin: constraint errors surface, second admin returns false', () => {
  const db = openDb();
  assert.throws(() => createAdmin(db, { username: 'a', passwordHash: null, totpSecret: 't', now: 1 }), /NOT NULL/);
  assert.equal(getAdmin(db), null);
  assert.equal(createAdmin(db, { username: 'a', passwordHash: 'h', totpSecret: 't', now: 1 }), true);
  assert.equal(createAdmin(db, { username: 'b', passwordHash: 'h', totpSecret: 't', now: 2 }), false);
});

test('tx(): a caught failing nested tx leaves no partial writes; outer writes commit', () => {
  const db = openDb();
  tx(db, () => {
    writeSettings(db, { outer: 1 });
    try {
      tx(db, () => { writeSettings(db, { inner: 1 }); throw new Error('inner'); });
      assert.fail('should throw');
    } catch (e) { assert.equal(e.message, 'inner'); }
    writeSettings(db, { after: 1 });
  });
  assert.deepEqual(readSettings(db), { outer: 1, after: 1 });
  assert.equal(db.isTransaction, false);
});

test('revokeCode: guarded against double revoke and used codes; state counts add up', () => {
  const db = openDb();
  const u = createUser(db, { name: 'A', email: 'a@x' });
  const dev = addDevice(db, { userId: u, publicKey: 'k', platform: 'p', now: 1 });
  const [a, b, c] = createCodes(db, { count: 3, now: 1 });
  assert.equal(revokeCode(db, a, 10), true);
  assert.equal(revokeCode(db, a, 20), false);
  assert.equal(getCode(db, a).revoked_at, 10);
  assert.equal(useCode(db, b, dev, 5), true);
  assert.equal(revokeCode(db, b, 30), false);
  assert.equal(getCode(db, b).revoked_at, null);
  const n = (state) => listCodes(db, { state }).total;
  assert.equal(n('unused') + n('used') + n('revoked'), n(undefined));
  assert.equal(n(undefined), 3);
  assert.equal(c.length, 14);
});

test('listCodes: an unknown state (even an inherited key) means no filter', () => {
  const db = openDb();
  createCodes(db, { count: 2, now: 1 });
  assert.equal(listCodes(db, { state: 'constructor' }).total, 2);
  assert.equal(listCodes(db, { state: 'bogus' }).rows.length, 2);
});

test('setGooId / adminSetGooId throw for an unknown user', () => {
  const db = openDb();
  assert.throws(() => setGooId(db, 999, 'abc'), /unknown user/);
  assert.throws(() => adminSetGooId(db, 999, 'abc'), /unknown user/);
  assert.throws(() => adminSetGooId(db, 999, null), /unknown user/);
});

test('openDb on a file: WAL, reopen keeps data and does not re-migrate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pp-db-'));
  try {
    const file = join(dir, 't.sqlite');
    let db = openDb(file);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    createUser(db, { name: 'A', email: 'a@x' });
    const v = db.prepare('PRAGMA user_version').get().user_version;
    assert.equal(v, 1);
    db.close();
    db = openDb(file);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(listUsers(db, {}).total, 1);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('listUsers: LIKE wildcards in q are literal', () => {
  const db = openDb();
  createUser(db, { name: 'Alice', email: 'a@x' });
  createUser(db, { name: '100% Bob', email: 'b@x' });
  assert.deepEqual(listUsers(db, { q: '%' }).rows.map((r) => r.name), ['100% Bob']);
  assert.equal(listUsers(db, { q: '_' }).total, 0);
});

test('locked refusal leaves goo_id and goo_id_locked_at unchanged', () => {
  const db = openDb();
  const a = createUser(db, { name: 'A', email: 'a@x' });
  setGooId(db, a, 'first', 500);
  assert.equal(setGooId(db, a, 'second', 900), 'locked');
  const u = getUser(db, a);
  assert.equal(u.goo_id, 'first'); assert.equal(u.goo_id_locked_at, 500);
});

test('Goo IDs are stored and matched lowercase', () => {
  const db = openDb(); const a = createUser(db, { name: 'A', email: 'a@x' }); const b = createUser(db, { name: 'B', email: 'b@x' });
  assert.equal(setGooId(db, a, '  AbC '), 'ok');
  assert.equal(getUser(db, a).goo_id, 'abc');
  assert.equal(setGooId(db, b, 'ABC'), 'taken');
  assert.equal(getUser(db, b).goo_id, null);
  assert.equal(findUserByGooId(db, ' ABC ').id, a);
  assert.equal(adminSetGooId(db, a, 'XyZ'), 'ok');
  assert.equal(getUser(db, a).goo_id, 'xyz');
  assert.equal(adminSetGooId(db, b, 'XYZ'), 'taken');
});
