import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { openDb } from '../server/db.js';
import { createWatchHub } from '../server/watches.js';
import { createLimiter } from '../server/limits.js';
import { DEFAULTS, getSettings, updateSettings } from '../server/settings.js';
import { createEventLog } from '../server/events.js';
import { createRegistry, createSession } from '../server/session.js';
import { getUser, updateUser, adminSetGooId } from '../server/repo/users.js';
import { createCodes, getCode } from '../server/repo/codes.js';
import { getDevice } from '../server/repo/devices.js';
import { queryEvents } from '../server/repo/events.js';

const AUTH_FAIL_WINDOW = 900_000;
const NOT_AUTHENTICATED = { type: 'error', reason: 'not_authenticated' };
const BAD_MESSAGE = { type: 'error', reason: 'bad_message' };
const SERVER_ERROR = { type: 'error', reason: 'server_error' };
const NO_GOO_ID = 'Set your Goo ID first';
const NOT_CONFIGURED = "Goo isn't configured on the server";
const PAUSED = 'Goo is paused by PeriPrint right now';
const NOT_PRO = 'This Goo ID isn’t PRO (or the ID is wrong)';
const ARMING = { type: 'state', state: 'arming', detail: 'Reading what’s there now…' };
const armed = (watchId) => ({ type: 'state', state: 'armed', detail: 'Waiting for a new one…', watchId });
const refused = (reason, detail = '') => ({ type: 'refused', reason, detail });
const ANN = { name: 'Ann', email: 'ann@x.io', status: 'active' };
const DEFAULT_LIMITS = { maxWatches: 1, maxArmMinutes: 30, armsPerHour: 30, peeksPerMinute: 6 };

// Lets every queued promise callback run (the fake Goo answers through promises).
const settle = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// Goo's /api/last answer for a search.
function lastSearch(query) {
  const words = query.split(' ');
  return { query, 'first-word': words[0], 'last-word': words.at(-1) };
}

// A phone's device key: P-256, SPKI DER as base64url; signs `periprint-auth:<nonce>` (IEEE-P1363, base64url).
function makeKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: (nonce) => sign('sha256', Buffer.from(`periprint-auth:${nonce}`), { key: privateKey, dsaEncoding: 'ieee-p1363' })
      .toString('base64url'),
  };
}

const welcomeOf = (c) => c.sent.find((m) => m.type === 'welcome');
const firedValues = (c) => c.sent.filter((m) => m.type === 'fired').map((m) => m.value);
const watchList = (g, userId) => g.hub.watches(userId).map((w) => [w.source, w.field]);

// The parts of an event row a test checks, detail parsed.
const shape = (r) => ({
  userId: r.user_id, deviceId: r.device_id, ip: r.ip, source: r.source, field: r.field, value: r.value,
  detail: r.detail == null ? null : JSON.parse(r.detail),
});

// Timer callbacks must never throw or reject: each harness collects what its callbacks
// threw, and every test must end with nothing collected.
const harnesses = [];
afterEach(() => {
  assert.deepEqual(harnesses.splice(0).flatMap((h) => h.errors), []);
});

// Real DB, settings, event log, limiter, registry and watch hub on one manual clock, with a
// scripted Goo. Timers (the hub's and each session's auth timeout) run only inside advance().
function setup({ settings, gooConfigured } = {}) {
  const db = openDb();
  if (settings) assert.equal(updateSettings(db, settings).ok, true);
  let t = 1_000_000;
  let created = 0;
  let ids = 0;
  let conns = 0;
  let hubClockFails = false;
  const timers = new Set();
  const pages = new Map(); // `${gooId}|${source}` -> what Goo shows now
  const queue = []; // one-off answers for the next fetches, in call order
  const fetches = [];
  const errors = []; // what timer callbacks threw or rejected with

  const now = () => t;
  const readSettings = () => getSettings(db);
  const setTimer = (fn, ms) => {
    if (!(Number.isFinite(ms) && ms >= 0)) errors.push(new Error(`setTimer got a bad delay: ${ms}`));
    const h = { due: t + ms, fn, n: created++ };
    timers.add(h);
    return h;
  };
  const clearTimer = (h) => { timers.delete(h); };
  const goo = {
    fetchSource(source, gooId) {
      fetches.push({ source, gooId });
      const next = queue.shift();
      return next ? next() : Promise.resolve(pages.get(`${gooId}|${source}`) ?? { error: `No last query for ${gooId}` });
    },
  };
  const logEvent = createEventLog({ db, getSettings: readSettings, now });
  const hub = createWatchHub({
    goo, getSettings: readSettings, logEvent, setTimer, clearTimer,
    now: () => {
      if (hubClockFails) throw new Error('clock broke');
      return t;
    },
    newId: () => `id${++ids}`,
  });
  const registry = createRegistry();
  const limiter = createLimiter(now);

  // Runs a timer callback, collecting a throw or a rejection, even a late one, instead of losing it.
  function run(fn) {
    try {
      return Promise.resolve(fn()).catch((e) => { errors.push(e); });
    } catch (e) {
      errors.push(e);
      return Promise.resolve();
    }
  }

  // Runs the timers due within ms in due order (ties in creation order), each with its promise chain.
  async function advance(ms) {
    const end = t + ms;
    for (;;) {
      let next = null;
      for (const h of timers) {
        if (h.due <= end && (!next || h.due < next.due || (h.due === next.due && h.n < next.n))) next = h;
      }
      if (!next) break;
      timers.delete(next);
      t = next.due;
      await Promise.race([run(next.fn), settle()]);
      await settle();
    }
    t = end;
  }

  // A new connection with an opened session: sent[0] is its challenge. Overrides replace createSession inputs.
  function connect({ ip = '1.2.3.4', connId = `conn${++conns}`, ...overrides } = {}) {
    const sent = [];
    const closes = [];
    const session = createSession({
      db, hub, registry, limiter, logEvent, getSettings: readSettings, now, ip, connId, setTimer, clearTimer,
      ...(gooConfigured === undefined ? {} : { gooConfigured }),
      send: (m) => { sent.push(m); },
      close: (code) => { closes.push(code); },
      ...overrides,
    });
    session.open();
    const msg = (m) => session.onMessage(typeof m === 'string' ? m : JSON.stringify(m));
    return { session, sent, closes, nonce: sent[0].nonce, msg };
  }

  // A new user: a fresh code and key, activated on a new connection.
  async function activateNew({ name = 'Ann', email = 'ann@x.io', ...opts } = {}) {
    const [code] = createCodes(db, { now: t });
    const key = makeKey();
    const c = connect(opts);
    await c.msg({ type: 'activate', code, publicKey: key.publicKey, name, email, platform: 'iOS', sig: key.sign(c.nonce) });
    assert.equal(c.sent.at(-1).type, 'welcome');
    return { ...c, key, code, userId: c.session.userId, deviceId: c.session.deviceId };
  }

  // The same phone on a new connection, signing that connection's nonce.
  async function authAs(phone, opts) {
    const c = connect(opts);
    await c.msg({ type: 'auth', deviceId: phone.deviceId, sig: phone.key.sign(c.nonce) });
    return { ...c, key: phone.key, userId: c.session.userId, deviceId: c.session.deviceId };
  }

  const g = {
    db, hub, registry, limiter, fetches, errors, now, advance, connect, activateNew, authAs,
    show(gooId, source, json) { pages.set(`${gooId}|${source}`, json); },
    hold() { const d = deferred(); queue.push(() => d.promise); return d; },
    failHubClock(on) { hubClockFails = on; },
    events: (type) => queryEvents(db, { type }).map((r) => ({ ...r })).reverse(), // oldest first
  };
  harnesses.push(g);
  return g;
}

// n failed auth attempts (an unknown device) from ip, each on its own connection.
async function failAuth(g, ip, n) {
  for (let i = 0; i < n; i++) {
    const c = g.connect({ ip });
    await c.msg({ type: 'auth', deviceId: 424242, sig: 'AAAA' });
    assert.deepEqual(c.sent.slice(1), [refused('unknown_device')]);
    assert.deepEqual(c.closes, [4401]);
  }
}

// --- the brief's cases ---

test('activate → welcome with deviceId, account.gooId null', async () => {
  const g = setup();
  const [code] = createCodes(g.db, { now: g.now() });
  const key = makeKey();
  const c = g.connect({ ip: '1.2.3.4' });
  assert.match(c.nonce, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(c.sent, [{ type: 'challenge', nonce: c.nonce }]);
  await c.msg({ type: 'activate', code, publicKey: key.publicKey, name: 'Ann', email: 'ann@x.io', platform: 'iOS', sig: key.sign(c.nonce) });
  const { userId, deviceId } = c.session;
  assert.ok(Number.isSafeInteger(userId) && Number.isSafeInteger(deviceId));
  assert.deepEqual(c.sent.slice(1), [{
    type: 'welcome',
    deviceId,
    account: { ...ANN, gooId: null, gooIdLocked: false },
    limits: DEFAULT_LIMITS,
    killSwitch: false,
    watches: [],
    pending: [],
  }]);
  assert.deepEqual(c.closes, []);
  assert.equal(c.session.ip, '1.2.3.4');
  assert.equal(g.registry.get(userId), c.session);
  assert.deepEqual(g.registry.all(), [{ userId, deviceId, session: c.session }]);
  const device = getDevice(g.db, deviceId);
  assert.equal(device.last_seen_at, g.now());
  assert.equal(device.last_ip, '1.2.3.4');
  assert.equal(getUser(g.db, userId).last_seen_at, g.now());
  assert.equal(g.events('activated').length, 1); // written by activate() itself
  assert.equal(g.events('auth_ok').length, 0);

  // A spent code is refused and the socket closes.
  const d = g.connect({ ip: '5.5.5.5' });
  assert.notEqual(d.nonce, c.nonce);
  const other = makeKey();
  await d.msg({ type: 'activate', code, publicKey: other.publicKey, name: 'Eve', email: 'eve@x.io', sig: other.sign(d.nonce) });
  assert.deepEqual(d.sent.slice(1), [refused('code_used')]);
  assert.deepEqual(d.closes, [4401]);
  assert.equal(d.session.userId, null);
  assert.equal(d.session.deviceId, null);
});

test('messages before auth are refused', async () => {
  const g = setup();
  const phone = await g.activateNew();
  phone.session.onClose();
  const c = g.connect();
  const early = [
    { type: 'setGooId', gooId: '12' }, { type: 'arm' }, { type: 'peek' }, { type: 'disarm' },
    { type: 'ack', id: 'x' }, { type: 'nope' }, { type: 'toString' },
  ];
  for (const m of early) await c.msg(m);
  assert.deepEqual(c.sent.slice(1), early.map(() => NOT_AUTHENTICATED));
  assert.deepEqual(c.closes, []); // open until the auth timeout: a client race isn't a refusal
  assert.equal(getUser(g.db, phone.userId).goo_id, null);
  assert.equal(g.fetches.length, 0);
  // the nonce is still unused
  await c.msg({ type: 'auth', deviceId: phone.deviceId, sig: phone.key.sign(c.nonce) });
  assert.equal(c.sent.at(-1).type, 'welcome');
});

test('auth timeout closes 4002', async () => {
  const g = setup();
  const c = g.connect();
  await g.advance(9_999);
  assert.deepEqual(c.closes, []);
  await g.advance(1);
  assert.deepEqual(c.closes, [4002]);
  assert.deepEqual(c.sent, [{ type: 'challenge', nonce: c.nonce }]);
  await c.msg({ type: 'ping' }); // closed: nothing is handled any more
  assert.equal(c.sent.length, 1);
  c.session.onClose();
  // an authenticated session is not timed out
  const a = await g.activateNew();
  await g.advance(10_000);
  assert.deepEqual(a.closes, []);
});

test("setGooId: ok, then locked; '  12 ' trimmed; another user's id → taken + goo_id_taken event", async () => {
  const g = setup();
  const a = await g.activateNew();
  const b = await g.activateNew({ name: 'Bob', email: 'bob@x.io', ip: '5.6.7.8' });

  let n = a.sent.length;
  await a.msg({ type: 'setGooId', gooId: '  12 ' });
  assert.deepEqual(a.sent.slice(n), [
    { type: 'gooIdResult', ok: true, reason: null },
    { type: 'account', account: { ...ANN, gooId: '12', gooIdLocked: true } },
  ]);
  assert.deepEqual(g.events('goo_id_set').map(shape), [
    { userId: a.userId, deviceId: a.deviceId, ip: '1.2.3.4', source: null, field: null, value: null, detail: { gooId: '12' } },
  ]);
  n = a.sent.length;
  await a.msg({ type: 'setGooId', gooId: '13' });
  assert.deepEqual(a.sent.slice(n), [{ type: 'gooIdResult', ok: false, reason: 'locked' }]);
  assert.equal(getUser(g.db, a.userId).goo_id, '12');

  n = b.sent.length;
  await b.msg({ type: 'setGooId', gooId: ' 12' });
  await b.msg({ type: 'setGooId', gooId: 'not an id' });
  await b.msg({ type: 'setGooId', gooId: 12 });
  await b.msg({ type: 'setGooId' });
  assert.deepEqual(b.sent.slice(n), [
    { type: 'gooIdResult', ok: false, reason: 'taken' },
    { type: 'gooIdResult', ok: false, reason: 'invalid' },
    { type: 'gooIdResult', ok: false, reason: 'invalid' },
    { type: 'gooIdResult', ok: false, reason: 'invalid' },
  ]);
  assert.equal(getUser(g.db, b.userId).goo_id, null); // nothing written on a refusal
  assert.deepEqual(g.events('goo_id_taken').map(shape), [
    { userId: b.userId, deviceId: b.deviceId, ip: '5.6.7.8', source: null, field: null, value: null, detail: { gooId: '12', otherUserId: a.userId } },
  ]);

  // stored lowercase, so the account push shows the stored form
  await b.msg({ type: 'setGooId', gooId: ' Pro_7 ' });
  assert.deepEqual(b.sent.at(-1), { type: 'account', account: { name: 'Bob', email: 'bob@x.io', status: 'active', gooId: 'pro_7', gooIdLocked: true } });
  assert.equal(g.events('goo_id_set').length, 2);
});

test('arm without gooId → state error', async () => {
  const g = setup();
  const a = await g.activateNew();
  const n = a.sent.length;
  await a.msg({ type: 'arm', source: 'last', field: 'query' });
  await a.msg({ type: 'peek' });
  assert.deepEqual(a.sent.slice(n), [
    { type: 'state', state: 'error', detail: NO_GOO_ID },
    { type: 'peekResult', value: null, error: NO_GOO_ID },
  ]);
  assert.equal(g.fetches.length, 0);
  assert.equal(g.limiter.size(), 0); // no budget used
  // the admin sets it: the next arm re-reads the user
  assert.equal(adminSetGooId(g.db, a.userId, '12', g.now()), 'ok');
  await a.msg({ type: 'arm' });
  assert.deepEqual(a.sent.slice(-2), [ARMING, armed('id1')]);
});

test('arm over armsPerHour → limit', async () => {
  const g = setup({ settings: { armsPerHour: 2 } });
  const a = await g.activateNew();
  await a.msg({ type: 'setGooId', gooId: '12' });
  await a.msg({ type: 'arm' });
  await a.msg({ type: 'arm' }); // a same-source re-arm still costs an arm
  const n = a.sent.length;
  await a.msg({ type: 'arm', source: 'last', field: 'last-word' });
  assert.deepEqual(a.sent.slice(n), [{ type: 'limit', which: 'armsPerHour' }]); // the hub never saw it
  assert.deepEqual(g.events('limit_hit').map(shape), [
    { userId: a.userId, deviceId: a.deviceId, ip: '1.2.3.4', source: 'last', field: 'last-word', value: null, detail: { which: 'armsPerHour' } },
  ]);
  assert.equal(g.events('arm').length, 2);
  assert.equal(g.fetches.length, 2);
  assert.deepEqual(watchList(g, a.userId), [['last', 'query']]);

  // an hour later the window has slid
  await a.msg({ type: 'disarm' });
  await g.advance(3_600_000);
  await a.msg({ type: 'arm' });
  assert.equal(g.events('arm').length, 3);
  // a per-user override wins over the global setting
  updateUser(g.db, a.userId, { limits: { armsPerHour: 1 } });
  await a.msg({ type: 'arm' });
  assert.deepEqual(a.sent.at(-1), { type: 'limit', which: 'armsPerHour' });
});

test('second session for the same user: first closed 4003, fired goes to the second', async () => {
  const g = setup();
  const a = await g.activateNew();
  await a.msg({ type: 'setGooId', gooId: '12' });
  g.show('12', 'last', lastSearch('old search'));
  await a.msg({ type: 'arm', source: 'last', field: 'query' });
  assert.deepEqual(a.sent.slice(-2), [ARMING, armed('id1')]);

  const b = await g.authAs(a, { ip: '5.6.7.8' });
  assert.deepEqual(a.closes, [4003]);
  assert.deepEqual(b.closes, []);
  assert.equal(g.registry.get(a.userId), b.session);
  assert.deepEqual(welcomeOf(b).watches, [{ watchId: 'id1', source: 'last', field: 'query', armedAt: 1_000_000 }]);
  const seenByA = a.sent.length;

  g.show('12', 'last', lastSearch('paris'));
  await g.advance(1000);
  assert.deepEqual(firedValues(b), ['paris']);
  assert.equal(a.sent.length, seenByA); // nothing reaches the replaced socket
  // the replaced socket's close arrives late: the newer session keeps the slot
  a.session.onClose();
  assert.equal(g.registry.get(a.userId), b.session);
  // auth_ok once, with the new connection's IP; the device was touched with it
  assert.deepEqual(g.events('auth_ok').map(shape), [
    { userId: a.userId, deviceId: a.deviceId, ip: '5.6.7.8', source: null, field: null, value: null, detail: null },
  ]);
  assert.equal(getDevice(g.db, a.deviceId).last_ip, '5.6.7.8');
});

test('suspended user → refused suspended with reason, close 4401', async () => {
  const g = setup();
  const a = await g.activateNew();
  a.session.onClose();
  updateUser(g.db, a.userId, { status: 'suspended', statusReason: 'Card declined' });
  const b = await g.authAs(a, { ip: '5.5.5.5' });
  assert.deepEqual(b.sent.slice(1), [refused('suspended', 'Card declined')]);
  assert.deepEqual(b.closes, [4401]);
  assert.equal(b.session.userId, null);
  assert.equal(g.registry.get(a.userId), null);
  assert.equal(g.limiter.count('authfail:5.5.5.5', AUTH_FAIL_WINDOW), 1); // a refusal counts against the IP
  await b.msg({ type: 'ping' }); // nothing is handled after a refusal
  assert.equal(b.sent.length, 2);

  updateUser(g.db, a.userId, { status: 'revoked', statusReason: null });
  const c = await g.authAs(a);
  assert.deepEqual(c.sent.slice(1), [refused('revoked')]);
  assert.deepEqual(c.closes, [4401]);
});

test('storeValues off → fire event has value null', async () => {
  const g = setup({ settings: { storeValues: false } });
  const a = await g.activateNew();
  await a.msg({ type: 'setGooId', gooId: '12' });
  g.show('12', 'last', lastSearch('old search'));
  await a.msg({ type: 'arm' });
  g.show('12', 'last', lastSearch('paris'));
  await g.advance(1000);
  assert.deepEqual(firedValues(a), ['paris']); // the phone still gets the value
  await a.msg({ type: 'peek' });
  assert.deepEqual(a.sent.at(-1), { type: 'peekResult', value: 'paris', error: null });
  const [fire] = g.events('fire');
  assert.deepEqual([fire.user_id, fire.source, fire.field, fire.value], [a.userId, 'last', 'query', null]);
  assert.deepEqual(g.events('peek').map((r) => r.value), [null]);
  // with storeValues on, values are kept
  assert.equal(updateSettings(g.db, { storeValues: true }).ok, true);
  await a.msg({ type: 'peek' });
  assert.deepEqual(g.events('peek').map((r) => r.value), [null, 'paris']);
});

test('ping → pong without auth', async () => {
  const g = setup();
  const phone = await g.activateNew();
  phone.session.onClose();
  const c = g.connect();
  await c.msg('{"type":"ping"}');
  await c.msg({ type: 'ping', at: 1 }); // parsed, not the exact string
  assert.deepEqual(c.sent.slice(1), [{ type: 'pong' }, { type: 'pong' }]);
  assert.deepEqual(c.closes, []);
  await c.msg({ type: 'auth', deviceId: phone.deviceId, sig: phone.key.sign(c.nonce) }); // the nonce is untouched
  await c.msg('{"type":"ping"}');
  assert.deepEqual(c.sent.slice(-2).map((m) => m.type), ['welcome', 'pong']);
});

// --- the rulings' cases ---

test('per-IP guard: 20 failures, then the 21st attempt is refused too_many_attempts unchecked', async () => {
  const g = setup();
  const phone = await g.activateNew({ ip: '9.9.9.9' });
  phone.session.onClose();
  await failAuth(g, '6.6.6.6', 20);
  assert.equal(g.events('auth_fail').length, 20);

  // even a valid signature is refused, without being checked
  const c = await g.authAs(phone, { ip: '6.6.6.6' });
  assert.deepEqual(c.sent.slice(1), [refused('too_many_attempts')]);
  assert.deepEqual(c.closes, [4401]);
  assert.equal(c.session.userId, null);
  assert.equal(g.events('auth_fail').length, 20); // no new auth_fail rows
  assert.equal(g.events('auth_ok').length, 0);

  // activation too: a spent code writes no code_reuse row, a fresh one isn't spent
  const key = makeKey();
  const [fresh] = createCodes(g.db, { now: g.now() });
  for (const code of [phone.code, fresh]) {
    const d = g.connect({ ip: '6.6.6.6' });
    await d.msg({ type: 'activate', code, publicKey: key.publicKey, name: 'Eve', email: 'eve@x.io', sig: key.sign(d.nonce) });
    assert.deepEqual(d.sent.slice(1), [refused('too_many_attempts')]);
    assert.deepEqual(d.closes, [4401]);
  }
  assert.equal(g.events('code_reuse').length, 0);
  assert.equal(getCode(g.db, fresh).used_at, null);
  assert.equal(g.events('auth_fail').length, 20);

  // without an IP, failures count under 'unknown'
  await failAuth(g, null, 1);
  assert.equal(g.limiter.count('authfail:unknown', AUTH_FAIL_WINDOW), 1);
});

test('per-IP guard: one limit_hit per window; another IP unaffected; checked again after the window', async () => {
  const g = setup();
  const phone = await g.activateNew({ ip: '9.9.9.9' });
  phone.session.onClose();
  await failAuth(g, '6.6.6.6', 20);
  for (let i = 0; i < 2; i++) {
    const c = await g.authAs(phone, { ip: '6.6.6.6' });
    assert.deepEqual(c.sent.slice(1), [refused('too_many_attempts')]);
  }
  assert.deepEqual(g.events('limit_hit').map(shape), [ // two blocked attempts, one row
    { userId: null, deviceId: null, ip: '6.6.6.6', source: null, field: null, value: null, detail: { which: 'authFailures' } },
  ]);

  const other = await g.authAs(phone, { ip: '7.7.7.7' });
  assert.equal(other.sent[1].type, 'welcome');
  other.session.onClose();

  await g.advance(AUTH_FAIL_WINDOW); // every failure was at one instant: all have slid out
  const back = await g.authAs(phone, { ip: '6.6.6.6' });
  assert.equal(back.sent[1].type, 'welcome');
  back.session.onClose();

  // successes neither count nor reset: 10 failures, a success, 10 more are all checked; then blocked
  await failAuth(g, '6.6.6.6', 10);
  (await g.authAs(phone, { ip: '6.6.6.6' })).session.onClose();
  await failAuth(g, '6.6.6.6', 10);
  for (let i = 0; i < 2; i++) {
    const c = await g.authAs(phone, { ip: '6.6.6.6' });
    assert.deepEqual(c.sent.slice(1), [refused('too_many_attempts')]);
  }
  assert.equal(g.events('limit_hit').length, 2); // one more for the new window
});

test('welcome: limits with a per-user override, killSwitch, watches and pending', async () => {
  const g = setup({ settings: { armsPerHour: 12 } });
  const a = await g.activateNew();
  assert.deepEqual(welcomeOf(a).limits, { ...DEFAULT_LIMITS, armsPerHour: 12 });
  updateUser(g.db, a.userId, { limits: { maxWatches: 2, peeksPerMinute: 9 } });
  await a.msg({ type: 'setGooId', gooId: '12' });
  g.show('12', 'last', lastSearch('old search'));
  await a.msg({ type: 'arm', source: 'last' }); // id1
  await a.msg({ type: 'arm', source: 'autofill', field: 'Email' }); // id2: the override allows two
  g.show('12', 'last', lastSearch('paris'));
  await g.advance(1000); // 'last' fires (id3), held until acked
  assert.deepEqual(firedValues(a), ['paris']);
  assert.equal(updateSettings(g.db, { killSwitch: true }).ok, true);
  a.session.onClose();

  const b = await g.authAs(a);
  assert.deepEqual(welcomeOf(b), {
    type: 'welcome',
    deviceId: a.deviceId,
    account: { ...ANN, gooId: '12', gooIdLocked: true },
    limits: { maxWatches: 2, maxArmMinutes: 30, armsPerHour: 12, peeksPerMinute: 9 },
    killSwitch: true,
    watches: [{ watchId: 'id2', source: 'autofill', field: 'Email', armedAt: 1_000_000 }],
    pending: [{ id: 'id3', value: 'paris', source: 'last', field: 'query' }],
  });
});

test('maxWatches 1: a same-source re-arm replaces, a different source gets limit maxWatches', async () => {
  const g = setup();
  const a = await g.activateNew();
  await a.msg({ type: 'setGooId', gooId: '12' });
  await a.msg({ type: 'arm', source: 'last', field: 'query' });
  await a.msg({ type: 'arm', source: 'last', field: 'first-word' });
  assert.deepEqual(watchList(g, a.userId), [['last', 'first-word']]);
  const n = a.sent.length;
  await a.msg({ type: 'arm', source: 'autofill', field: 'Email' });
  assert.deepEqual(a.sent.slice(n), [{ type: 'limit', which: 'maxWatches' }]);
  assert.deepEqual(g.events('limit_hit').map(shape), [
    { userId: a.userId, deviceId: a.deviceId, ip: '1.2.3.4', source: 'autofill', field: 'Email', value: null, detail: { which: 'maxWatches' } },
  ]);
  const armRow = (field, watchId) => ({ userId: a.userId, deviceId: a.deviceId, ip: '1.2.3.4', source: 'last', field, value: null, detail: { watchId } });
  assert.deepEqual(g.events('arm').map(shape), [armRow('query', 'id1'), armRow('first-word', 'id2')]);

  // an unknown source and a non-string field are coerced like the hub does
  await a.msg({ type: 'arm', source: 'nope', field: 7 });
  assert.deepEqual(watchList(g, a.userId), [['last', 'query']]);
  // an arm the hub refuses logs no arm event
  g.show('12', 'last', { error: 'Pro status required' });
  await a.msg({ type: 'arm' });
  assert.deepEqual(a.sent.at(-1), { type: 'state', state: 'error', detail: NOT_PRO });
  assert.equal(g.events('arm').length, 3);
});

test('maxWatches counts arms in flight: two concurrent arms on different sources, one is refused', async () => {
  const g = setup();
  const a = await g.activateNew();
  await a.msg({ type: 'setGooId', gooId: '12' });
  const first = a.msg({ type: 'arm', source: 'last' });
  const second = a.msg({ type: 'arm', source: 'autofill' }); // while the first's baseline is in flight
  await Promise.all([first, second]);
  assert.deepEqual(watchList(g, a.userId), [['last', 'query']]);
  assert.deepEqual(a.sent.filter((m) => m.type === 'limit'), [{ type: 'limit', which: 'maxWatches' }]);
});

test('a superseded same-source arm leaves its source counted while the newer arm is in flight', async () => {
  const g = setup();
  const a = await g.activateNew();
  await a.msg({ type: 'setGooId', gooId: '12' });
  const older = g.hold();
  const newer = g.hold();
  const first = a.msg({ type: 'arm', source: 'last' });
  const second = a.msg({ type: 'arm', source: 'last', field: 'first-word' }); // supersedes the first in the hub
  older.resolve({ error: 'No last query for 12' });
  await first; // done, without a watch
  await a.msg({ type: 'arm', source: 'autofill' });
  assert.deepEqual(a.sent.at(-1), { type: 'limit', which: 'maxWatches' }); // 'last' is still arming
  newer.resolve({ error: 'No last query for 12' });
  await second;
  assert.deepEqual(watchList(g, a.userId), [['last', 'first-word']]);
});

test('peek: peeksPerMinute, and a peek during the kill switch gets the text and consumes no budget', async () => {
  const g = setup({ settings: { peeksPerMinute: 2 } });
  const a = await g.activateNew();
  await a.msg({ type: 'setGooId', gooId: '12' });
  g.show('12', 'last', lastSearch('paris texas'));
  assert.equal(updateSettings(g.db, { killSwitch: true }).ok, true);
  for (let i = 0; i < 3; i++) await a.msg({ type: 'peek' });
  assert.deepEqual(a.sent.slice(-3), [1, 2, 3].map(() => ({ type: 'peekResult', value: null, error: PAUSED })));
  assert.equal(g.fetches.length, 0);

  assert.equal(updateSettings(g.db, { killSwitch: false }).ok, true);
  await a.msg({ type: 'peek', source: 'last', field: 'first-word' });
  await a.msg({ type: 'peek', source: 'nope', field: 5 }); // coerced: last / query
  await a.msg({ type: 'peek' });
  assert.deepEqual(a.sent.slice(-3), [
    { type: 'peekResult', value: 'paris', error: null }, // Goo's empty error is sent as null
    { type: 'peekResult', value: 'paris texas', error: null },
    { type: 'limit', which: 'peeksPerMinute' },
  ]);
  assert.equal(g.fetches.length, 2);
  const who = { userId: a.userId, deviceId: a.deviceId, ip: '1.2.3.4' };
  assert.deepEqual(g.events('peek').map(shape), [
    { ...who, source: 'last', field: 'first-word', value: 'paris', detail: null },
    { ...who, source: 'last', field: 'query', value: 'paris texas', detail: null },
  ]);
  assert.deepEqual(g.events('limit_hit').map(shape), [
    { ...who, source: 'last', field: 'query', value: null, detail: { which: 'peeksPerMinute' } },
  ]);

  // a minute later the window has slid; Goo's error comes back in the result and the event
  await g.advance(60_000);
  g.show('12', 'last', { error: 'Pro status required' });
  await a.msg({ type: 'peek' });
  assert.deepEqual(a.sent.at(-1), { type: 'peekResult', value: '', error: NOT_PRO });
  assert.deepEqual(shape(g.events('peek').at(-1)), { ...who, source: 'last', field: 'query', value: '', detail: { error: NOT_PRO } });
  // "No last query" is no error: the value is empty and the error null
  g.show('12', 'last', { error: 'No last query for 12' });
  await a.msg({ type: 'peek' });
  assert.deepEqual(a.sent.at(-1), { type: 'peekResult', value: '', error: null });
  assert.deepEqual(shape(g.events('peek').at(-1)), { ...who, source: 'last', field: 'query', value: '', detail: null });
});

test('arm during the kill switch gets the pause text and uses no armsPerHour budget', async () => {
  const g = setup({ settings: { armsPerHour: 1, killSwitch: true } });
  const a = await g.activateNew();
  await a.msg({ type: 'arm' });
  assert.deepEqual(a.sent.at(-1), { type: 'state', state: 'error', detail: NO_GOO_ID }); // the Goo ID comes first
  await a.msg({ type: 'setGooId', gooId: '12' });
  const n = a.sent.length;
  await a.msg({ type: 'arm' });
  await a.msg({ type: 'arm', source: 'autofill' });
  assert.deepEqual(a.sent.slice(n), [1, 2].map(() => ({ type: 'state', state: 'error', detail: PAUSED })));
  assert.equal(g.fetches.length, 0); // the hub never saw them
  assert.equal(g.limiter.size(), 0);
  assert.equal(g.events('limit_hit').length, 0);

  assert.equal(updateSettings(g.db, { killSwitch: false }).ok, true);
  await a.msg({ type: 'arm' }); // the hour's one arm is still there
  assert.deepEqual(a.sent.slice(-2), [ARMING, armed('id1')]);
  await a.msg({ type: 'arm' });
  assert.deepEqual(a.sent.at(-1), { type: 'limit', which: 'armsPerHour' });
});

test('a peek still in flight when the socket closes sends nothing, and is still logged', async () => {
  const g = setup();
  const a = await g.activateNew();
  await a.msg({ type: 'setGooId', gooId: '12' });
  const answer = g.hold();
  const n = a.sent.length;
  const peeking = a.msg({ type: 'peek' });
  a.session.onClose();
  answer.resolve(lastSearch('paris'));
  await peeking;
  assert.equal(a.sent.length, n);
  assert.deepEqual(g.events('peek').map((r) => r.value), ['paris']);
});

test('gooConfigured false refuses arm and peek before any limit or hub call', async () => {
  const g = setup({ gooConfigured: false });
  const a = await g.activateNew();
  await a.msg({ type: 'arm' }); // no Goo ID comes first
  assert.deepEqual(a.sent.at(-1), { type: 'state', state: 'error', detail: NO_GOO_ID });
  await a.msg({ type: 'setGooId', gooId: '12' });
  const n = a.sent.length;
  await a.msg({ type: 'arm' });
  await a.msg({ type: 'peek' });
  assert.deepEqual(a.sent.slice(n), [
    { type: 'state', state: 'error', detail: NOT_CONFIGURED },
    { type: 'peekResult', value: null, error: NOT_CONFIGURED },
  ]);
  assert.equal(updateSettings(g.db, { killSwitch: true }).ok, true); // checked after this one
  await a.msg({ type: 'arm' });
  await a.msg({ type: 'peek' });
  assert.deepEqual(a.sent.slice(-2), [
    { type: 'state', state: 'error', detail: NOT_CONFIGURED },
    { type: 'peekResult', value: null, error: NOT_CONFIGURED },
  ]);
  assert.equal(g.fetches.length, 0);
  assert.equal(g.limiter.size(), 0);
  assert.equal(g.events('limit_hit').length + g.events('arm').length + g.events('peek').length, 0);
});

test('bad JSON gets bad_message; auth-only messages before auth get not_authenticated; a second auth gets bad_message', async () => {
  const g = setup();
  const phone = await g.activateNew();
  phone.session.onClose();
  const c = g.connect();
  const junk = ['not json', '[1,2]', 'null', '"auth"', '42', '{}', '{"type":5}', '{"type":null}', Buffer.from('{"type":"ping"}')];
  for (const text of junk) await c.session.onMessage(text);
  assert.deepEqual(c.sent.slice(1), junk.map(() => BAD_MESSAGE));
  await c.msg({ type: 'setGooId', gooId: '12' });
  assert.deepEqual(c.sent.at(-1), NOT_AUTHENTICATED);
  assert.deepEqual(c.closes, []); // still open

  await c.msg({ type: 'auth', deviceId: phone.deviceId, sig: phone.key.sign(c.nonce) });
  assert.equal(c.sent.at(-1).type, 'welcome');
  const n = c.sent.length;
  const wrong = [
    { type: 'auth', deviceId: phone.deviceId, sig: phone.key.sign(c.nonce) },
    { type: 'activate', code: 'X', publicKey: phone.key.publicKey, sig: 'x' },
    { type: 'nope' }, { type: '__proto__' },
    { type: 'disarm', watchId: 5 }, { type: 'disarm', watchId: false },
    { type: 'ack', id: 7 }, { type: 'ack' },
  ];
  for (const m of wrong) await c.msg(m);
  assert.deepEqual(c.sent.slice(n), wrong.map(() => BAD_MESSAGE));
  assert.deepEqual(c.closes, []);
  assert.equal(g.events('auth_ok').length, 1);
});

test('onClose of a replaced session does not detach the hub; the owner’s close does', async () => {
  const g = setup();
  const a = await g.activateNew();
  await a.msg({ type: 'setGooId', gooId: '12' });
  await a.msg({ type: 'arm' });
  const b = await g.authAs(a);
  a.session.onClose(); // the replaced socket's close arrives after the newer one took over
  a.session.onClose(); // idempotent
  assert.equal(g.registry.get(a.userId), b.session);
  await g.advance(61_000); // past graceSeconds: still attached, no grace disarm
  assert.equal(g.hub.count(a.userId), 1);
  assert.equal(g.events('disarm').length, 0);

  b.session.onClose();
  assert.equal(g.registry.get(a.userId), null);
  assert.deepEqual(g.registry.all(), []);
  await g.advance(60_000); // detached: the grace runs out
  assert.equal(g.hub.count(a.userId), 0);
  assert.deepEqual(g.events('disarm').map((r) => JSON.parse(r.detail)), [{ why: 'grace' }]);
  b.session.onClose(); // idempotent
});

test('kick sends refused and closes 4401; pushAccount sends updated fields', async () => {
  const g = setup();
  const a = await g.activateNew();
  a.session.pushAccount();
  assert.deepEqual(a.sent.at(-1), { type: 'account', account: { ...ANN, gooId: null, gooIdLocked: false } });
  updateUser(g.db, a.userId, { name: 'Bea', email: 'bea@x.io' });
  assert.equal(adminSetGooId(g.db, a.userId, 'Zed', g.now()), 'ok');
  a.session.pushAccount();
  assert.deepEqual(a.sent.at(-1), { type: 'account', account: { name: 'Bea', email: 'bea@x.io', status: 'active', gooId: 'zed', gooIdLocked: true } });

  await a.msg({ type: 'arm' });
  a.session.kick('suspended', 'Chargeback');
  assert.deepEqual(a.sent.at(-1), refused('suspended', 'Chargeback'));
  assert.deepEqual(a.closes, [4401]);
  const n = a.sent.length;
  a.session.kick('revoked', 'again'); // no-op once closed
  a.session.pushAccount(); // no-op once closed
  await a.msg({ type: 'ping' }); // nothing is handled after close
  g.show('zed', 'last', lastSearch('paris'));
  await g.advance(1000); // the hub's push finds the session closed
  assert.equal(a.sent.length, n);
  assert.deepEqual(a.closes, [4401]);
  assert.deepEqual(g.hub.pending(a.userId).map((p) => p.value), ['paris']); // kept for the next welcome
  assert.equal(g.registry.get(a.userId), a.session); // until the socket's close arrives
  a.session.onClose();
  assert.equal(g.registry.get(a.userId), null);

  // before auth: pushAccount sends nothing; kick without a detail sends ''
  const c = g.connect();
  c.session.pushAccount();
  c.session.kick('device_revoked');
  assert.deepEqual(c.sent.slice(1), [refused('device_revoked')]);
  assert.deepEqual(c.closes, [4401]);
});

test('event log: auth_ok once per connection (throttle); always without a connId', () => {
  const db = openDb();
  const logEvent = createEventLog({ db, getSettings: () => DEFAULTS, now: () => 7 });
  const authOk = { type: 'auth_ok', userId: 1, deviceId: 2, ip: '1.2.3.4' };
  logEvent({ ...authOk, connId: 'c1' });
  logEvent({ ...authOk, connId: 'c1' });
  assert.equal(queryEvents(db, { type: 'auth_ok' }).length, 1);
  logEvent({ ...authOk, connId: 'c2' });
  logEvent(authOk);
  logEvent(authOk);
  assert.equal(queryEvents(db, { type: 'auth_ok' }).length, 4);
  logEvent({ type: 'limit_hit', connId: 'c1' });
  logEvent({ type: 'limit_hit', connId: 'c1' });
  assert.equal(queryEvents(db, { type: 'limit_hit' }).length, 2); // only auth_ok is throttled
});

test('event log: the auth_ok throttle remembers the last 10,000 connections', () => {
  const db = openDb();
  const logEvent = createEventLog({ db, getSettings: () => DEFAULTS, now: () => 7 });
  for (let i = 0; i <= 10_000; i++) logEvent({ type: 'auth_ok', connId: i }); // 10,001: the oldest is forgotten
  logEvent({ type: 'auth_ok', connId: 0 }); // logged again
  logEvent({ type: 'auth_ok', connId: 10_000 }); // still remembered
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'auth_ok'").get().n, 10_002);
});

test('event log: ts from now(); a value is kept only while storeValues is on', () => {
  const db = openDb();
  let storeValues = true;
  const logEvent = createEventLog({ db, getSettings: () => ({ ...DEFAULTS, storeValues }), now: () => 42 });
  logEvent({ type: 'fire', userId: 1, deviceId: 2, ip: '1.2.3.4', source: 'last', field: 'query', value: 'paris', detail: { n: 1 }, connId: 'c1' });
  storeValues = false;
  logEvent({ type: 'peek', userId: 1, deviceId: 2, source: 'last', field: 'query', value: 'rome' });
  const [peek, fire] = queryEvents(db, {}).map((r) => ({ ...r }));
  assert.deepEqual(fire, { id: 1, ts: 42, user_id: 1, device_id: 2, type: 'fire', source: 'last', field: 'query', value: 'paris', detail: '{"n":1}', ip: '1.2.3.4' });
  assert.deepEqual(peek, { id: 2, ts: 42, user_id: 1, device_id: 2, type: 'peek', source: 'last', field: 'query', value: null, detail: null, ip: null });
});

test('event log: a failing write does not throw; stdout gets metadata only', (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const db = openDb();
  db.close();
  const logEvent = createEventLog({ db, getSettings: () => DEFAULTS, now: () => 1 });
  assert.doesNotThrow(() => logEvent({ type: 'peek', userId: 1, value: 'secret search', detail: { gooId: 'my-goo-id' } }));
  assert.doesNotThrow(() => logEvent(undefined));
  assert.deepEqual(logged.mock.calls.map((c) => c.arguments.slice(0, 2)), [['event log failed:', 'peek'], ['event log failed:', undefined]]);
  assert.equal(logged.mock.calls[0].arguments[2], 'database is not open');
  assert.doesNotMatch(JSON.stringify(logged.mock.calls.map((c) => c.arguments)), /secret search|my-goo-id/);
});

// --- more of the session's contract ---

test('registry: one session per user; claim returns the one it replaced; release only by the holder', () => {
  const r = createRegistry();
  const s1 = { n: 1 };
  const s2 = { n: 2 };
  assert.equal(r.claim(1, 10, s1), null);
  assert.equal(r.claim(1, 10, s1), null); // the same session again
  assert.equal(r.get(1), s1);
  assert.equal(r.claim(1, 11, s2), s1);
  assert.equal(r.release(1, s1), false);
  assert.equal(r.get(1), s2);
  assert.equal(r.get(2), null);
  r.claim(2, 20, s1);
  assert.deepEqual(r.all(), [{ userId: 1, deviceId: 11, session: s2 }, { userId: 2, deviceId: 20, session: s1 }]);
  assert.equal(r.release(1, s2), true);
  assert.equal(r.get(1), null);
  assert.equal(r.release(1, s2), false);
  assert.equal(r.release(3, undefined), false);
  assert.deepEqual(r.all(), [{ userId: 2, deviceId: 20, session: s1 }]);
});

test('auth is one synchronous block: hub pushes reach the new socket right after its welcome', async () => {
  const g = setup();
  const a = await g.activateNew();
  await a.msg({ type: 'setGooId', gooId: '12' });
  await a.msg({ type: 'arm' }); // id1
  const c = g.connect();
  const handled = c.session.onMessage(JSON.stringify({ type: 'auth', deviceId: a.deviceId, sig: a.key.sign(c.nonce) }));
  g.hub.disarm(a.userId, 'admin'); // before the auth's promise has settled
  await handled;
  assert.deepEqual(c.sent.slice(1).map((m) => m.type), ['welcome', 'state']);
  assert.deepEqual(c.sent.at(-1), { type: 'state', state: 'error', detail: 'Not armed: PeriPrint support disarmed this.', watchId: 'id1' });
});

test('disarm and ack go to the hub', async () => {
  const g = setup();
  const a = await g.activateNew();
  await a.msg({ type: 'setGooId', gooId: '12' });
  await a.msg({ type: 'arm' }); // id1
  await a.msg({ type: 'disarm', watchId: 'id1' });
  assert.deepEqual(a.sent.at(-1), { type: 'state', state: 'idle', detail: '', watchId: 'id1' });
  await a.msg({ type: 'arm' }); // id2
  await a.msg({ type: 'disarm' }); // all of them
  assert.deepEqual(a.sent.at(-1), { type: 'state', state: 'idle', detail: '', watchId: 'id2' });
  await a.msg({ type: 'arm' }); // id3
  await a.msg({ type: 'disarm', watchId: null }); // null is absent: all of them
  assert.deepEqual(a.sent.at(-1), { type: 'state', state: 'idle', detail: '', watchId: 'id3' });
  await a.msg({ type: 'arm' }); // id4
  await a.msg({ type: 'disarm', watchId: 4 }); // any other non-string is refused
  assert.deepEqual(a.sent.at(-1), BAD_MESSAGE);
  assert.deepEqual(watchList(g, a.userId), [['last', 'query']]);
  await a.msg({ type: 'disarm', watchId: 'id4' });
  assert.deepEqual(g.events('disarm').map((r) => JSON.parse(r.detail)), [1, 2, 3, 4].map(() => ({ why: 'user' })));

  await a.msg({ type: 'arm' }); // id5
  g.show('12', 'last', lastSearch('paris'));
  await g.advance(1000);
  const [fired] = a.sent.filter((m) => m.type === 'fired');
  assert.equal(fired.value, 'paris');
  await a.msg({ type: 'ack', id: fired.id });
  assert.deepEqual(g.hub.pending(a.userId), []);
  a.session.onClose();
  const b = await g.authAs(a);
  assert.deepEqual(welcomeOf(b).pending, []); // not delivered again after the ack
});

test('the nonce signs one attempt only and never comes from the client', async () => {
  const g = setup();
  const phone = await g.activateNew();
  phone.session.onClose();

  // a nonce the client picks is ignored
  const c = g.connect();
  await c.msg({ type: 'auth', deviceId: phone.deviceId, nonce: 'mine', sig: phone.key.sign('mine') });
  assert.deepEqual(c.sent.slice(1), [refused('bad_signature')]);

  // a signature over another connection's nonce doesn't replay
  const d = g.connect();
  const e = g.connect();
  await e.msg({ type: 'auth', deviceId: phone.deviceId, sig: phone.key.sign(d.nonce) });
  assert.deepEqual(e.sent.slice(1), [refused('bad_signature')]);
  // on its own connection it works, once
  await d.msg({ type: 'auth', deviceId: phone.deviceId, sig: phone.key.sign(d.nonce) });
  assert.equal(d.sent.at(-1).type, 'welcome');
  await d.msg({ type: 'auth', deviceId: phone.deviceId, sig: phone.key.sign(d.nonce) });
  assert.deepEqual(d.sent.at(-1), BAD_MESSAGE);
  assert.equal(g.events('auth_ok').length, 1);
});

test('an unexpected error while handling activate/auth replies server_error and closes 1011', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const g = setup();
  const phone = await g.activateNew();
  // a real write failure: touchDevice's UPDATE now fails in SQLite
  g.db.exec(`CREATE TRIGGER touch_fails BEFORE UPDATE OF last_seen_at ON devices
    BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);

  // auth: touchDevice fails before the slot is claimed
  const c = await g.authAs(phone);
  assert.deepEqual(c.sent.slice(1), [SERVER_ERROR]);
  assert.deepEqual(c.closes, [1011]);
  assert.equal(c.session.userId, null);
  assert.equal(g.registry.get(phone.userId), phone.session); // the open session keeps its slot
  assert.deepEqual(phone.closes, []);
  await c.msg({ type: 'ping' }); // closed: nothing more is handled
  assert.equal(c.sent.length, 2);
  c.session.onClose();
  assert.equal(g.registry.get(phone.userId), phone.session);

  // activate: the same
  const [code] = createCodes(g.db, { now: g.now() });
  const key = makeKey();
  const d = g.connect();
  await d.msg({ type: 'activate', code, publicKey: key.publicKey, name: 'Bob', email: 'bob@x.io', sig: key.sign(d.nonce) });
  assert.deepEqual(d.sent.slice(1), [SERVER_ERROR]);
  assert.deepEqual(d.closes, [1011]);
  d.session.onClose();
  assert.deepEqual(g.registry.all().map((x) => x.session), [phone.session]);

  // and a failure before the check (the session's clock)
  const e = g.connect({ now: () => { throw new Error('clock broke'); } });
  await e.msg({ type: 'auth', deviceId: phone.deviceId, sig: phone.key.sign(e.nonce) });
  assert.deepEqual(e.sent.slice(1), [SERVER_ERROR]);
  assert.deepEqual(e.closes, [1011]);

  assert.deepEqual(logged.mock.calls.map((x) => x.arguments), [
    ['session error:', 'auth', 'disk I/O error'],
    ['session error:', 'activate', 'disk I/O error'],
    ['session error:', 'auth', 'clock broke'],
  ]);
});

test('an auth failing after it claimed the slot closes 1011; its onClose releases the slot only while it owns it', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const g = setup();
  const phone = await g.activateNew();
  await phone.msg({ type: 'setGooId', gooId: '12' });
  await phone.msg({ type: 'arm' });
  const brokenSettings = () => { throw new Error('database is locked'); };

  // d replaces phone, then fails reading the settings for its welcome
  const d = await g.authAs(phone, { getSettings: brokenSettings });
  assert.deepEqual(d.sent.slice(1), [SERVER_ERROR]);
  assert.deepEqual(d.closes, [1011]);
  assert.deepEqual(phone.closes, [4003]);
  assert.equal(g.registry.get(phone.userId), d.session);

  // a newer session takes over before d's close arrives: d's onClose leaves it alone
  const e = await g.authAs(phone);
  assert.equal(welcomeOf(e).watches.length, 1);
  assert.deepEqual(d.closes, [1011]); // already closed: replaced() did nothing
  d.session.onClose();
  assert.equal(g.registry.get(phone.userId), e.session);
  await g.advance(61_000); // the hub is still attached to e: no grace disarm
  assert.equal(g.hub.count(phone.userId), 1);

  // f fails the same way and still owns the slot when its close arrives: released, hub detached
  const f = await g.authAs(phone, { getSettings: brokenSettings });
  assert.deepEqual(f.closes, [1011]);
  assert.deepEqual(e.closes, [4003]);
  f.session.onClose();
  assert.equal(g.registry.get(phone.userId), null);
  await g.advance(60_000); // detached: the grace runs out
  assert.deepEqual(g.events('disarm').map((r) => JSON.parse(r.detail)), [{ why: 'grace' }]);
  assert.deepEqual(logged.mock.calls.map((x) => x.arguments), [
    ['session error:', 'auth', 'database is locked'],
    ['session error:', 'auth', 'database is locked'],
  ]);
});

test('an unexpected error replies server_error and keeps the socket open; onMessage never rejects', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const g = setup();
  let broken = false;
  const a = await g.activateNew({
    getSettings: () => {
      if (broken) throw new Error('database is locked');
      return getSettings(g.db);
    },
  });
  await a.msg({ type: 'setGooId', gooId: '12' });
  broken = true;
  await a.msg({ type: 'arm' });
  await a.msg({ type: 'peek' });
  await a.msg({ type: 'ping' });
  assert.deepEqual(a.sent.slice(-3), [SERVER_ERROR, SERVER_ERROR, { type: 'pong' }]);
  assert.deepEqual(a.closes, []);
  assert.deepEqual(logged.mock.calls.map((x) => x.arguments), [
    ['session error:', 'arm', 'database is locked'],
    ['session error:', 'peek', 'database is locked'],
  ]);
  broken = false;
  await a.msg({ type: 'arm' });
  assert.equal(g.hub.count(a.userId), 1);
});

test('an arm whose hub call throws releases its source: the next arm on another source goes ahead', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const g = setup();
  const a = await g.activateNew();
  await a.msg({ type: 'setGooId', gooId: '12' });
  g.failHubClock(true); // hub.arm throws after its baseline
  await a.msg({ type: 'arm', source: 'last' });
  assert.deepEqual(a.sent.slice(-2), [ARMING, SERVER_ERROR]);
  assert.deepEqual(logged.mock.calls.map((x) => x.arguments), [['session error:', 'arm', 'clock broke']]);
  g.failHubClock(false);
  await a.msg({ type: 'arm', source: 'autofill' }); // maxWatches 1: nothing is left in flight
  assert.deepEqual(watchList(g, a.userId), [['autofill', 'Name']]);
  assert.deepEqual(a.closes, []);
});
