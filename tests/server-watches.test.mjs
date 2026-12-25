import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createWatchHub } from '../server/watches.js';
import { DEFAULTS } from '../server/settings.js';

const MIN = 60_000;
const ARMING = { type: 'state', state: 'arming', detail: 'Reading what’s there now…' };
const PAUSED = 'Goo is paused by PeriPrint right now';
const NOT_PRO = 'This Goo ID isn’t PRO (or the ID is wrong)';
const DISARMED = { ok: false, error: 'Disarmed', fatal: false };

const armed = (watchId, detail = 'Waiting for a new one…') => ({ type: 'state', state: 'armed', detail, watchId });
const firedIn = (msgs) => msgs.filter((m) => m.type === 'fired');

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

// Timer callbacks must never throw or reject: each harness collects what its callbacks
// threw, and every test must end with nothing collected.
const harnesses = [];
afterEach(() => {
  assert.deepEqual(harnesses.splice(0).flatMap((h) => h.errors), []);
});

// A hub on a manual clock with a scripted Goo. Timers run only inside advance().
function setup(overrides = {}) {
  const settings = { ...DEFAULTS, ...overrides };
  let t = 0;
  let created = 0;
  let ids = 0;
  const timers = new Set();
  const pages = new Map(); // `${gooId}|${source}` -> what Goo shows now
  const queue = []; // one-off answers for the next fetches, in call order (an Error rejects)
  const fetches = [];
  const events = [];
  const errors = []; // what timer callbacks threw or rejected with
  let logFails = () => false;
  let settingsFail = false;
  let clockFails = false;

  const goo = {
    fetchSource(source, gooId) {
      fetches.push({ source, gooId, at: t });
      const next = queue.shift();
      return next ? next() : Promise.resolve(pages.get(`${gooId}|${source}`) ?? { error: `No last query for ${gooId}` });
    },
  };
  const hub = createWatchHub({
    goo,
    getSettings: () => {
      if (settingsFail) throw new Error('database is locked');
      return { ...settings };
    },
    logEvent: (ev) => {
      events.push(ev);
      if (logFails(ev)) throw new Error('database is locked');
    },
    now: () => {
      if (clockFails) throw new Error('clock broke');
      return t;
    },
    setTimer: (fn, ms) => {
      // Node runs a NaN or negative delay after 1 ms, but this clock would never run a NaN one.
      if (!(Number.isFinite(ms) && ms >= 0)) errors.push(new Error(`setTimer got a bad delay: ${ms}`));
      const h = { due: t + ms, fn, n: created++ };
      timers.add(h);
      return h;
    },
    clearTimer: (h) => { timers.delete(h); },
    newId: () => `id${++ids}`,
  });

  // Runs a timer callback, collecting a throw or a rejection, even a late one, instead of losing it.
  function run(fn) {
    try {
      return Promise.resolve(fn()).catch((e) => { errors.push(e); });
    } catch (e) {
      errors.push(e);
      return Promise.resolve();
    }
  }

  // Runs the timers due within ms in due order (ties in creation order). Each callback and
  // its promise chain finish before the next one runs, except a poll held open by hold().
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

  const g = {
    hub, settings, timers, fetches, events, errors, advance,
    failLog(pred) { logFails = pred; },
    failSettings(on) { settingsFail = on; },
    failClock(on) { clockFails = on; },
    show(gooId, source, json) { pages.set(`${gooId}|${source}`, json); },
    answerNext(...jsons) { for (const j of jsons) queue.push(() => (j instanceof Error ? Promise.reject(j) : Promise.resolve(j))); },
    hold() { const d = deferred(); queue.push(() => d.promise); return d; },
    connect(userId) {
      const msgs = [];
      hub.attach(userId, (m) => { msgs.push(m); return true; });
      return msgs;
    },
    arm: (userId, opts = {}) => hub.arm({ userId, deviceId: `dev-${userId}`, gooId: '12', source: 'last', field: 'query', maxArmMinutes: 30, ...opts }),
    disarms: () => events.filter((e) => e.type === 'disarm'),
  };
  harnesses.push(g);
  return g;
}

test('two users on the same gooId+source share one fetch per tick, each fires from its own baseline', async () => {
  const g = setup();
  const a = g.connect('a');
  const b = g.connect('b');
  g.show('12', 'last', lastSearch('old search'));
  assert.deepEqual(await g.arm('a'), { ok: true, watchId: 'id1' });
  g.show('12', 'last', lastSearch('paris'));
  assert.deepEqual(await g.arm('b', { field: 'first-word' }), { ok: true, watchId: 'id2' });
  assert.deepEqual(a, [ARMING, armed('id1')]);
  assert.deepEqual(b, [ARMING, armed('id2')]);
  assert.equal(g.fetches.length, 2); // one fresh baseline each
  assert.deepEqual(g.hub.live(), [
    { userId: 'a', gooId: '12', source: 'last', field: 'query', armedAt: 0, subscribers: 2 },
    { userId: 'b', gooId: '12', source: 'last', field: 'first-word', armedAt: 0, subscribers: 2 },
  ]);

  await g.advance(1000); // one shared fetch: 'paris' is new for a, but it is b's own baseline
  assert.equal(g.fetches.length, 3);
  assert.deepEqual(firedIn(a), [{ type: 'fired', id: 'id3', value: 'paris', source: 'last', field: 'query' }]);
  assert.deepEqual(firedIn(b), []);
  assert.equal(g.hub.count('a'), 0);
  assert.equal(g.hub.count('b'), 1);

  g.show('12', 'last', lastSearch('new york'));
  await g.advance(1000);
  assert.equal(g.fetches.length, 4);
  assert.deepEqual(firedIn(b), [{ type: 'fired', id: 'id4', value: 'new', source: 'last', field: 'first-word' }]);
  assert.deepEqual(g.events, [
    { type: 'fire', userId: 'a', deviceId: 'dev-a', source: 'last', field: 'query', value: 'paris' },
    { type: 'fire', userId: 'b', deviceId: 'dev-b', source: 'last', field: 'first-word', value: 'new' },
  ]);
  assert.ok(g.fetches.every((f) => f.source === 'last' && f.gooId === '12'));

  await g.advance(10_000);
  assert.equal(g.fetches.length, 4); // nobody left on the poller
});

test('settle sources fire only after two identical polls', async () => {
  const g = setup();
  const a = g.connect('a');
  const b = g.connect('b');
  g.show('7', 'last-bd', { query: 'x', bd: '', bdOrQuery: 'x' });
  await g.arm('a', { gooId: '7', source: 'last-bd', field: 'bdOrQuery' });
  await g.arm('b', { gooId: '7', source: 'last-bd', field: 'query' });

  g.show('7', 'last-bd', { query: 'will arnett', bd: '', bdOrQuery: 'will arnett' });
  await g.advance(1000); // new for both, not settled yet
  assert.deepEqual([...firedIn(a), ...firedIn(b)], []);

  g.show('7', 'last-bd', { query: 'will arnett', bd: '04/05/1970', bdOrQuery: '04/05/1970' });
  await g.advance(1000); // b's field is unchanged: settled. a's value changed: not yet
  assert.deepEqual(firedIn(b).map((m) => m.value), ['will arnett']);
  assert.deepEqual(firedIn(a), []);

  await g.advance(1000); // a's value is the same twice
  assert.deepEqual(firedIn(a).map((m) => m.value), ['04/05/1970']);
});

test('a poll with nothing new clears the settle state', async () => {
  const g = setup();
  const u = g.connect('u');
  const cher = { query: 'cher', bd: '20/05/1946', bdOrQuery: '20/05/1946' };
  g.show('7', 'last-bd', { query: 'x', bd: '', bdOrQuery: 'x' });
  await g.arm('u', { gooId: '7', source: 'last-bd', field: 'bdOrQuery' });
  g.show('7', 'last-bd', cher);
  await g.advance(1000); // first sight of cher
  g.show('7', 'last-bd', { error: 'No last query for 7' });
  await g.advance(1000); // nothing new: forget it
  g.show('7', 'last-bd', cher);
  await g.advance(1000); // first sight again, not the second
  assert.deepEqual(firedIn(u), []);
  await g.advance(1000);
  assert.deepEqual(firedIn(u).map((m) => m.value), ['20/05/1946']);
});

test('fired while detached → pending, delivered value kept until ack, gone after ack', async () => {
  const g = setup();
  const before = g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  await g.arm('u');
  g.hub.detach('u'); // the phone is reconnecting
  g.show('12', 'last', lastSearch('rome'));
  await g.advance(1000);
  const held = { id: 'id2', value: 'rome', source: 'last', field: 'query' };
  assert.deepEqual(g.hub.pending('u'), [held]);
  assert.deepEqual(firedIn(before), []); // no socket got it
  assert.equal(g.timers.size, 1); // only the hold timer: no poll, max-time or grace timer left

  const after = g.connect('u'); // welcome.pending carries it; attach itself re-delivers nothing
  assert.deepEqual(after, []);
  g.hub.ack('u', 'id404');
  g.hub.ack('someone-else', 'id2');
  assert.deepEqual(g.hub.pending('u'), [held]);
  g.hub.ack('u', 'id2');
  assert.deepEqual(g.hub.pending('u'), []);
  g.hub.detach('u');
  assert.equal(g.timers.size, 0); // no watches: no grace timer
  g.connect('u');
  assert.deepEqual(g.hub.pending('u'), []); // not again after ack

  // Delivered live: still held until the phone acks it.
  const live = g.connect('u');
  await g.arm('u'); // baseline: rome
  g.show('12', 'last', lastSearch('oslo'));
  await g.advance(1000);
  assert.deepEqual(firedIn(live), [{ type: 'fired', id: 'id4', value: 'oslo', source: 'last', field: 'query' }]);
  assert.deepEqual(g.hub.pending('u'), [{ id: 'id4', value: 'oslo', source: 'last', field: 'query' }]);
  g.hub.ack('u', 'id4');
  assert.deepEqual(g.hub.pending('u'), []);
  assert.equal(g.timers.size, 0);
  assert.deepEqual(g.disarms(), []);
});

test('pending expires after firedHoldMinutes', async () => {
  const g = setup({ firedHoldMinutes: 2 });
  g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  await g.arm('u');
  g.show('12', 'last', lastSearch('rome'));
  await g.advance(1000);
  assert.equal(g.hub.pending('u').length, 1);
  await g.advance(2 * MIN - 1);
  assert.equal(g.hub.pending('u').length, 1);
  await g.advance(1);
  assert.deepEqual(g.hub.pending('u'), []);
  assert.equal(g.timers.size, 0);
});

test('detach then no attach within graceSeconds → disarm why=grace; attach within → still armed', async () => {
  const g = setup({ graceSeconds: 30 });
  g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  await g.arm('u');
  g.hub.detach('u');
  await g.advance(30_000 - 1);
  assert.equal(g.hub.count('u'), 1);
  g.connect('u'); // back in time
  await g.advance(5 * MIN);
  assert.equal(g.hub.count('u'), 1);
  assert.deepEqual(g.disarms(), []);

  g.hub.detach('u');
  await g.advance(30_000);
  assert.equal(g.hub.count('u'), 0);
  assert.deepEqual(g.disarms(), [{ type: 'disarm', userId: 'u', deviceId: 'dev-u', source: 'last', field: 'query', detail: { why: 'grace' } }]);
  assert.equal(g.timers.size, 0);
  const n = g.fetches.length;
  await g.advance(10_000);
  assert.equal(g.fetches.length, n);
});

test('an arm that completes after the phone detached is covered by the grace timer', async () => {
  const g = setup({ graceSeconds: 30 });
  g.connect('u');
  const baseline = g.hold();
  const arming = g.arm('u');
  g.hub.detach('u'); // dropped mid-arm: there is no watch yet to keep
  baseline.resolve(lastSearch('old'));
  assert.equal((await arming).ok, true);
  await g.advance(30_000);
  assert.equal(g.hub.count('u'), 0);
  assert.deepEqual(g.disarms().map((e) => e.detail.why), ['grace']);
  assert.equal(g.timers.size, 0);
});

test('maxArmMinutes reached → disarm why=max_time', async () => {
  const g = setup();
  const u = g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  const { watchId } = await g.arm('u', { maxArmMinutes: 2 });
  await g.advance(2 * MIN - 1);
  assert.equal(g.hub.count('u'), 1);
  await g.advance(1);
  assert.equal(g.hub.count('u'), 0);
  assert.deepEqual(u.at(-1), { type: 'state', state: 'error', detail: 'Not armed: the time limit was reached. Arm again.', watchId });
  assert.deepEqual(g.disarms(), [{ type: 'disarm', userId: 'u', deviceId: 'dev-u', source: 'last', field: 'query', detail: { why: 'max_time' } }]);
  assert.equal(g.timers.size, 0);
  const n = g.fetches.length;
  await g.advance(10_000);
  assert.equal(g.fetches.length, n);
});

test('setKillSwitch(true) disarms all with why=kill_switch and arm() is refused', async () => {
  const g = setup();
  const a = g.connect('a');
  const b = g.connect('b');
  g.show('12', 'last', lastSearch('old'));
  g.show('34', 'autofill', { clean: 'Ann Lee', Name: 'Ann Lee', First: 'Ann', Last: 'Lee' });
  const wa = (await g.arm('a')).watchId;
  const wb = (await g.arm('b', { gooId: '34', source: 'autofill', field: 'Name' })).watchId;

  g.hub.setKillSwitch(true);
  assert.deepEqual(a.at(-1), { type: 'state', state: 'error', detail: PAUSED, watchId: wa });
  assert.deepEqual(b.at(-1), { type: 'state', state: 'error', detail: PAUSED, watchId: wb });
  assert.deepEqual(g.disarms().map((e) => [e.userId, e.detail.why]), [['a', 'kill_switch'], ['b', 'kill_switch']]);
  assert.deepEqual(g.hub.live(), []);
  assert.equal(g.timers.size, 0);

  const n = g.fetches.length;
  assert.deepEqual(await g.arm('a'), { ok: false, error: PAUSED, fatal: false });
  assert.deepEqual(a.slice(-2), [ // refused without an arming push first
    { type: 'state', state: 'error', detail: PAUSED, watchId: wa },
    { type: 'state', state: 'error', detail: PAUSED },
  ]);
  await g.advance(10_000);
  assert.equal(g.fetches.length, n); // refused before any fetch, and nothing polls

  g.hub.setKillSwitch(false);
  assert.equal((await g.arm('a')).ok, true);
  g.settings.killSwitch = true; // the stored setting refuses too
  assert.deepEqual(await g.arm('b'), { ok: false, error: PAUSED, fatal: false });
});

test('the kill switch is re-checked after the baseline', async () => {
  const g = setup();
  const u = g.connect('u');
  let baseline = g.hold();
  let arming = g.arm('u');
  g.settings.killSwitch = true; // switched on in settings while the baseline was in flight
  baseline.resolve(lastSearch('old'));
  assert.deepEqual(await arming, { ok: false, error: PAUSED, fatal: false });
  assert.deepEqual(u, [ARMING, { type: 'state', state: 'error', detail: PAUSED }]);
  assert.deepEqual(g.hub.live(), []);

  g.settings.killSwitch = false;
  baseline = g.hold();
  arming = g.arm('u');
  g.hub.setKillSwitch(true); // switched on through the hub: the arm is cancelled and told why
  baseline.resolve(lastSearch('old'));
  assert.deepEqual(await arming, DISARMED);
  assert.deepEqual(u.slice(2), [ARMING, { type: 'state', state: 'error', detail: PAUSED }]); // and nothing more
  assert.deepEqual(g.events, []);
  assert.deepEqual(g.hub.live(), []);
  assert.equal(g.timers.size, 0);
});

test('poller stops (no more fetches) when the last subscriber leaves', async () => {
  const g = setup();
  const a = g.connect('a');
  const b = g.connect('b');
  g.show('12', 'last', lastSearch('old'));
  const wa = (await g.arm('a')).watchId;
  const wb = (await g.arm('b')).watchId;
  await g.advance(1000);
  assert.equal(g.fetches.length, 3);

  g.hub.disarm('a', 'user');
  assert.deepEqual(a.at(-1), { type: 'state', state: 'idle', detail: '', watchId: wa });
  await g.advance(1000);
  assert.equal(g.fetches.length, 4); // b still watching
  assert.deepEqual(g.hub.live().map((w) => [w.userId, w.subscribers]), [['b', 1]]);

  g.hub.disarm('b', 'user', wb);
  assert.deepEqual(b.at(-1), { type: 'state', state: 'idle', detail: '', watchId: wb });
  await g.advance(10_000);
  assert.equal(g.fetches.length, 4);
  assert.equal(g.timers.size, 0);
  assert.deepEqual(g.disarms(), [
    { type: 'disarm', userId: 'a', deviceId: 'dev-a', source: 'last', field: 'query', detail: { why: 'user' } },
    { type: 'disarm', userId: 'b', deviceId: 'dev-b', source: 'last', field: 'query', detail: { why: 'user' } },
  ]);
});

test('a fetch in flight when its poller stops neither fires nor polls again', async () => {
  const g = setup();
  const u = g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  await g.arm('u');
  const poll = g.hold();
  await g.advance(1000); // the poll is in flight
  g.hub.disarm('u', 'user'); // last subscriber gone: the poller stops
  await g.arm('u'); // a new poller on the same key
  poll.resolve(lastSearch('late news')); // the old poll answers, new for the baseline
  await settle();
  assert.deepEqual(firedIn(u), []);
  assert.equal(g.timers.size, 2); // the new poller's tick and the new watch's max time
  await g.advance(1000);
  assert.equal(g.fetches.length, 4); // baseline, held poll, new baseline, one new poll
  assert.deepEqual(firedIn(u), []);
});

test('fatal Go error ends the watch with the readGo message', async () => {
  const g = setup();
  const u = g.connect('u');
  const v = g.connect('v');
  g.show('12', 'autofill', { clean: 'Ann Lee', Name: 'Ann Lee', First: 'Ann', Last: 'Lee' });
  const wu = (await g.arm('u', { source: 'autofill', field: 'Name' })).watchId;
  const wv = (await g.arm('v', { source: 'autofill', field: 'First' })).watchId;
  g.show('12', 'autofill', { error: 'Invalid goo_id or PRO status required' });
  await g.advance(1000);
  assert.deepEqual(u.at(-1), { type: 'state', state: 'error', detail: NOT_PRO, watchId: wu });
  assert.deepEqual(v.at(-1), { type: 'state', state: 'error', detail: NOT_PRO, watchId: wv });
  assert.deepEqual(g.events, [
    { type: 'goo_error', userId: 'u', deviceId: 'dev-u', source: 'autofill', field: 'Name', detail: { error: NOT_PRO } },
    { type: 'goo_error', userId: 'v', deviceId: 'dev-v', source: 'autofill', field: 'First', detail: { error: NOT_PRO } },
  ]); // and no disarm event
  assert.deepEqual(g.hub.live(), []);
  assert.equal(g.timers.size, 0);
  const n = g.fetches.length;
  await g.advance(10_000);
  assert.equal(g.fetches.length, n);

  // A fatal baseline refuses to arm, without retrying.
  const redirected = 'Go refused the request from PeriPrint’s server (redirected it)';
  g.show('12', 'last', { error: 'go_redirected', status: 302 });
  assert.deepEqual(await g.arm('u'), { ok: false, error: redirected, fatal: true });
  assert.deepEqual(u.at(-1), { type: 'state', state: 'error', detail: redirected });
  assert.equal(g.fetches.length, n + 1);
  assert.deepEqual(g.hub.live(), []);
  assert.deepEqual(g.events.at(-1), { type: 'goo_error', userId: 'u', deviceId: 'dev-u', source: 'last', field: 'query', detail: { error: redirected } });
});

test('arm retries the baseline up to 3 times on net errors, then refuses', async () => {
  const g = setup();
  const u = g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  g.answerNext({ error: 'go_challenged', status: 403 }, { error: 'go_unreachable' });
  assert.deepEqual(await g.arm('u'), { ok: true, watchId: 'id1' });
  assert.equal(g.fetches.length, 3);
  assert.deepEqual(u, [ARMING, armed('id1')]);
  await g.advance(1000);
  assert.deepEqual(firedIn(u), []); // the third answer is the baseline

  const v = g.connect('v');
  const refused = 'Go connection unreachable. Not armed.';
  g.answerNext({ error: 'go_unreachable' }, { error: 'go_bad_json', status: 200 }, { error: 'go_unreachable' });
  assert.deepEqual(await g.arm('v', { gooId: '34' }), { ok: false, error: refused, fatal: false });
  assert.equal(g.fetches.length, 7); // u: 3 + one poll, v: 3
  assert.deepEqual(v, [ARMING, { type: 'state', state: 'error', detail: refused }]);
  assert.equal(g.hub.count('v'), 0);
  assert.deepEqual(g.events, [{ type: 'goo_error', userId: 'v', deviceId: 'dev-v', source: 'last', field: 'query', detail: { error: 'Go connection unreachable' } }]);
});

test('an arm whose fetch rejects on every try resolves as unreachable and leaves no trace', async () => {
  const g = setup();
  const u = g.connect('u');
  const refused = 'Go connection unreachable. Not armed.';
  g.answerNext(new Error('boom'), new Error('boom'), new Error('boom'));
  assert.deepEqual(await g.arm('u'), { ok: false, error: refused, fatal: false });
  assert.equal(g.fetches.length, 3);
  assert.deepEqual(u, [ARMING, { type: 'state', state: 'error', detail: refused }]);
  assert.deepEqual(g.events, [{ type: 'goo_error', userId: 'u', deviceId: 'dev-u', source: 'last', field: 'query', detail: { error: 'Go connection unreachable' } }]);
  assert.deepEqual(g.hub.live(), []);
  assert.equal(g.timers.size, 0);

  // The next arm on the same source arms and fires normally.
  g.show('12', 'last', lastSearch('old'));
  const { watchId } = await g.arm('u');
  assert.deepEqual(u.slice(2), [ARMING, armed(watchId)]);
  g.show('12', 'last', lastSearch('rome'));
  await g.advance(1000);
  assert.deepEqual(firedIn(u).map((m) => m.value), ['rome']);
});

test('a peek whose fetch rejects resolves as unreachable', async () => {
  const g = setup();
  g.answerNext(new Error('boom'));
  assert.deepEqual(await g.hub.peek({ gooId: '12', source: 'last', field: 'query' }), { value: '', error: 'Go connection unreachable' });
  assert.equal(g.fetches.length, 1);
});

test('arming on an empty Goo ("No last query") arms without a retry and fires on the first search', async () => {
  const g = setup();
  const u = g.connect('u');
  assert.deepEqual(await g.arm('u', { gooId: '7', field: 'first-word' }), { ok: true, watchId: 'id1' });
  assert.equal(g.fetches.length, 1); // "No last query" is not an error: nothing to retry
  assert.deepEqual(u, [ARMING, armed('id1')]);
  assert.deepEqual(g.events, []);
  g.show('7', 'last', lastSearch('cat videos'));
  await g.advance(1000);
  assert.deepEqual(firedIn(u).map((m) => m.value), ['cat']);
});

test('arm coerces an unknown source to last and an invalid field to the source default', async () => {
  const g = setup();
  g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  g.show('12', 'last-bd', { query: 'x', bd: '', bdOrQuery: 'x' });
  await g.arm('u', { source: 'constructor', field: 'bogus' });
  await g.arm('u', { source: 'last-bd', field: 'Name' });
  assert.deepEqual(g.hub.watches('u').map((w) => [w.source, w.field]), [['last', 'query'], ['last-bd', 'bdOrQuery']]);
  assert.deepEqual(g.fetches.map((f) => f.source), ['last', 'last-bd']);
});

test('peek reuses a fresh poller result (no extra fetch)', async () => {
  const g = setup({ pollMs: 5000 });
  g.connect('u');
  g.show('12', 'last', lastSearch('old search'));
  await g.arm('u');
  await g.advance(5000); // the poller's result is from t=5000
  const n = g.fetches.length;
  assert.deepEqual(await g.hub.peek({ gooId: '12', source: 'last', field: 'first-word' }), { value: 'old', error: '' });
  await g.advance(999);
  assert.deepEqual(await g.hub.peek({ gooId: '12', source: 'last', field: 'last-word' }), { value: 'search', error: '' });
  assert.equal(g.fetches.length, n);

  await g.advance(1); // 1000 ms old: a fetch of its own
  g.show('12', 'last', lastSearch('blue moon'));
  assert.deepEqual(await g.hub.peek({ gooId: '12', source: 'last', field: 'query' }), { value: 'blue moon', error: '' });
  assert.equal(g.fetches.length, n + 1);
  assert.equal(g.hub.count('u'), 1); // the peek doesn't feed the watch...
  await g.hub.peek({ gooId: '12', source: 'last', field: 'query' });
  assert.equal(g.fetches.length, n + 2); // ...nor the poller's result

  // No poller: one fetch, with the source and field coerced.
  g.show('99', 'last', { error: 'go_challenged', status: 403 });
  assert.deepEqual(await g.hub.peek({ gooId: '99', source: 'nope', field: 'bogus' }), { value: '', error: 'Go is busy' });
  assert.deepEqual(g.fetches.at(-1), { source: 'last', gooId: '99', at: 6000 });
});

test('a poll that started before a subscriber joined never fires it (ordering guard)', async () => {
  const g = setup();
  const a = g.connect('a');
  const b = g.connect('b');
  g.show('12', 'last', lastSearch('old'));
  await g.arm('a');
  const poll = g.hold();
  await g.advance(1000); // the poll starts while Goo still shows 'old'
  g.show('12', 'last', lastSearch('paris'));
  await g.arm('b'); // b's baseline is the newer 'paris'
  poll.resolve(lastSearch('old')); // the older answer arrives after b joined
  await settle();
  assert.deepEqual([...firedIn(a), ...firedIn(b)], []); // 'old' vs b's 'paris' is not new
  assert.equal(g.hub.count('b'), 1);

  g.show('12', 'last', lastSearch('rome'));
  await g.advance(1000); // started after b joined: both evaluate it
  assert.deepEqual(firedIn(a).map((m) => m.value), ['rome']);
  assert.deepEqual(firedIn(b).map((m) => m.value), ['rome']);
});

test('a stale poll’s non-fatal error reaches only the subscribers already watching when it started', async () => {
  const g = setup();
  const a = g.connect('a');
  const b = g.connect('b');
  g.show('12', 'last', lastSearch('old'));
  const wa = (await g.arm('a')).watchId;
  const poll = g.hold();
  await g.advance(1000);
  const wb = (await g.arm('b')).watchId;
  poll.resolve({ error: 'go_challenged', status: 403 });
  await settle();
  assert.deepEqual(a.at(-1), armed(wa, 'Go is busy. Still watching…'));
  assert.deepEqual(b, [ARMING, armed(wb)]); // no "Still watching…" for b
  assert.deepEqual(g.events, [{ type: 'goo_error', userId: 'a', deviceId: 'dev-a', source: 'last', field: 'query', detail: { error: 'Go is busy' } }]);
  assert.equal(g.hub.count('b'), 1);
});

test('a stale poll’s fatal error ends only the subscribers already watching when it started', async () => {
  const g = setup();
  const a = g.connect('a');
  const b = g.connect('b');
  g.show('12', 'autofill', { clean: 'Ann Lee', Name: 'Ann Lee', First: 'Ann', Last: 'Lee' });
  const wa = (await g.arm('a', { source: 'autofill', field: 'Name' })).watchId;
  const poll = g.hold();
  await g.advance(1000);
  const wb = (await g.arm('b', { source: 'autofill', field: 'Name' })).watchId;
  poll.resolve({ error: 'Invalid goo_id or PRO status required' });
  await settle();
  assert.deepEqual(a.at(-1), { type: 'state', state: 'error', detail: NOT_PRO, watchId: wa });
  assert.deepEqual(b.at(-1), armed(wb));
  assert.deepEqual(g.events.map((e) => [e.type, e.userId]), [['goo_error', 'a']]);

  g.show('12', 'autofill', { error: 'Invalid goo_id or PRO status required' });
  await g.advance(1000); // b's first own poll
  assert.deepEqual(b.at(-1), { type: 'state', state: 'error', detail: NOT_PRO, watchId: wb });
  assert.deepEqual(g.hub.live(), []);
});

test('disarm during an in-flight arm cancels it', async () => {
  const g = setup();
  const u = g.connect('u');
  const baseline = g.hold();
  const arming = g.arm('u');
  assert.deepEqual(u, [ARMING]);
  g.hub.disarm('u', 'user'); // no watch yet: the arm is cancelled and the phone goes idle
  const idle = { type: 'state', state: 'idle', detail: '' };
  assert.deepEqual(u, [ARMING, idle]);
  baseline.resolve(lastSearch('old'));
  assert.deepEqual(await arming, DISARMED);
  assert.deepEqual(u, [ARMING, idle]); // nothing more
  assert.deepEqual(g.events, []); // no watch, so no disarm event
  assert.deepEqual(g.hub.live(), []);
  assert.equal(g.timers.size, 0);
  await g.advance(10_000);
  assert.equal(g.fetches.length, 1);

  // Disarming one watch by its id leaves an arm in flight alone.
  g.show('12', 'last', lastSearch('old'));
  const { watchId } = await g.arm('u');
  const slow = g.hold();
  const other = g.arm('u', { source: 'last-deleted', field: 'last-deleted' });
  g.hub.disarm('u', 'user', watchId);
  slow.resolve({ 'last-deleted': 'secret' });
  assert.equal((await other).ok, true);
  assert.deepEqual(g.hub.watches('u').map((w) => w.source), ['last-deleted']);
});

test('a cancelled in-flight arm is told why, with no watchId and no disarm event', async () => {
  const cases = [
    ['user', (hub) => hub.disarm('u', 'user'), { type: 'state', state: 'idle', detail: '' }],
    ['admin', (hub) => hub.disarm('u', 'admin'), { type: 'state', state: 'error', detail: 'Not armed: PeriPrint support disarmed this.' }],
    ['suspended', (hub) => hub.disarm('u', 'suspended'), { type: 'state', state: 'error', detail: 'Not armed: your PeriPrint account is paused.' }],
    ['kill switch', (hub) => hub.setKillSwitch(true), { type: 'state', state: 'error', detail: PAUSED }],
  ];
  for (const [name, cancel, told] of cases) {
    const g = setup();
    const u = g.connect('u');
    const baseline = g.hold();
    const arming = g.arm('u');
    cancel(g.hub);
    assert.deepEqual(u, [ARMING, told], name);
    baseline.resolve(lastSearch('old'));
    assert.deepEqual(await arming, DISARMED, name);
    assert.deepEqual(u, [ARMING, told], name); // nothing more
    assert.deepEqual(g.events, [], name);
    assert.deepEqual(g.hub.live(), [], name);
  }
});

test('a newer arm on the same source supersedes an in-flight one; another source does not', async () => {
  const g = setup();
  const u = g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  g.show('12', 'last-deleted', { 'last-deleted': 'secret' });
  const slow = g.hold();
  const first = g.arm('u');
  const other = g.arm('u', { source: 'last-deleted', field: 'last-deleted' });
  const second = g.arm('u', { field: 'last-word' });
  const wOther = (await other).watchId;
  const wSecond = (await second).watchId;
  slow.resolve(lastSearch('old'));
  assert.deepEqual(await first, DISARMED);
  assert.deepEqual(g.hub.watches('u').map((w) => [w.source, w.field]), [['last-deleted', 'last-deleted'], ['last', 'last-word']]);
  assert.deepEqual(u, [ARMING, ARMING, ARMING, armed(wOther), armed(wSecond)]); // nothing for the superseded arm
});

test('arming() lists a user’s arms in flight: only during the baseline, gone at once when cancelled', async () => {
  const g = setup();
  g.connect('u');
  const noLast = { error: 'No last query for 12' };
  assert.deepEqual(g.hub.arming('u'), []);

  // success: listed while the baseline is in flight (per user), gone once armed
  let baseline = g.hold();
  let arming = g.arm('u');
  assert.deepEqual(g.hub.arming('u'), ['last']);
  assert.deepEqual(g.hub.arming('v'), []);
  baseline.resolve(lastSearch('old'));
  assert.equal((await arming).ok, true);
  assert.deepEqual(g.hub.arming('u'), []);

  // failure: gone once refused
  baseline = g.hold();
  arming = g.arm('u', { source: 'autofill', field: 'Name' });
  assert.deepEqual(g.hub.arming('u'), ['autofill']);
  baseline.resolve({ error: 'Invalid goo_id or PRO status required' });
  assert.equal((await arming).fatal, true);
  assert.deepEqual(g.hub.arming('u'), []);

  // supersede: the newer arm keeps the entry when the older one finishes
  const older = g.hold();
  const newer = g.hold();
  const first = g.arm('u', { source: 'last-bd', field: 'query' });
  const second = g.arm('u', { source: 'last-bd', field: 'bd' });
  assert.deepEqual(g.hub.arming('u'), ['last-bd']);
  older.resolve(noLast);
  assert.deepEqual(await first, DISARMED);
  assert.deepEqual(g.hub.arming('u'), ['last-bd']);
  newer.resolve(noLast);
  assert.equal((await second).ok, true);
  assert.deepEqual(g.hub.arming('u'), []);

  // a disarm of all, or the kill switch: gone at once, while the baseline is still in flight
  for (const cancel of [(hub) => hub.disarm('u', 'user'), (hub) => hub.setKillSwitch(true)]) {
    baseline = g.hold();
    arming = g.arm('u', { source: 'last-deleted' });
    assert.deepEqual(g.hub.arming('u'), ['last-deleted']);
    cancel(g.hub);
    assert.deepEqual(g.hub.arming('u'), []);
    baseline.resolve(noLast);
    assert.deepEqual(await arming, DISARMED);
    g.hub.setKillSwitch(false);
  }

  // a baseline that throws: the arm rejects and its entry is still released
  g.answerNext({ get error() { throw new Error('bad answer'); } });
  await assert.rejects(g.arm('u'), /bad answer/);
  assert.deepEqual(g.hub.arming('u'), []);
});

test('arming again on the same source replaces the watch silently, leaving exactly one', async () => {
  const g = setup();
  const u = g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  const first = (await g.arm('u')).watchId;
  await g.advance(30_000);
  const second = (await g.arm('u', { field: 'last-word' })).watchId;
  assert.deepEqual(g.hub.watches('u'), [{ watchId: second, source: 'last', field: 'last-word', armedAt: 30_000 }]);
  assert.equal(g.hub.count('u'), 1);
  assert.deepEqual(g.hub.live().map((w) => w.subscribers), [1]);
  assert.deepEqual(g.events, []); // no disarm event
  assert.deepEqual(u.filter((m) => m.watchId === first), [armed(first)]); // nothing pushed for the old one
  assert.equal(g.timers.size, 2); // one poll timer and the new max-time timer: the old one is cleared
});

test('disarm pushes the reason text for each why and logs it', async () => {
  const texts = {
    grace: 'Not armed: the connection was lost. Arm again.',
    max_time: 'Not armed: the time limit was reached. Arm again.',
    admin: 'Not armed: PeriPrint support disarmed this.',
    kill_switch: 'Goo is paused by PeriPrint right now',
    suspended: 'Not armed: your PeriPrint account is paused.',
  };
  for (const [why, detail] of Object.entries(texts)) {
    const g = setup();
    const u = g.connect('u');
    const { watchId } = await g.arm('u');
    g.hub.disarm('u', why);
    assert.deepEqual(u.at(-1), { type: 'state', state: 'error', detail, watchId }, why);
    assert.deepEqual(g.disarms(), [{ type: 'disarm', userId: 'u', deviceId: 'dev-u', source: 'last', field: 'query', detail: { why } }], why);
    assert.equal(g.timers.size, 0, why);
  }
});

test('disarm with a watchId removes only that watch of that user; with no watches or arms it does nothing', async () => {
  const g = setup();
  const u = g.connect('u');
  const v = g.connect('v');
  const wu = (await g.arm('u')).watchId;
  const wu2 = (await g.arm('u', { source: 'last-deleted', field: 'last-deleted' })).watchId;
  const wv = (await g.arm('v')).watchId;
  const pushed = u.length + v.length;
  g.hub.disarm('u', 'admin', wv); // v's watch is not u's
  g.hub.disarm('w', 'user'); // no watches, no arms: no push, no event
  assert.equal(u.length + v.length, pushed);
  assert.deepEqual(g.events, []);

  g.hub.disarm('u', 'user', wu);
  assert.deepEqual(g.hub.watches('u').map((w) => w.watchId), [wu2]);
  assert.deepEqual(g.hub.watches('v').map((w) => w.watchId), [wv]);
  assert.deepEqual(g.disarms().map((e) => [e.userId, e.source]), [['u', 'last']]);
  g.hub.disarm('v', 'user', null); // a JSON null watchId means all of them
  assert.equal(g.hub.count('v'), 0);
});

test('a poll whose fetch rejects counts as unreachable and the poller keeps going', async () => {
  const g = setup();
  const u = g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  const { watchId } = await g.arm('u');
  g.answerNext(new Error('boom'));
  await g.advance(1000);
  assert.deepEqual(u.at(-1), armed(watchId, 'Go connection unreachable. Still watching…'));
  g.show('12', 'last', lastSearch('rome'));
  await g.advance(2000);
  assert.deepEqual(firedIn(u).map((m) => m.value), ['rome']);
});

test('an error streak logs goo_error once, pushes "Still watching…" each time and "Waiting for a new one…" on recovery', async () => {
  const g = setup();
  const u = g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  const { watchId } = await g.arm('u');
  g.show('12', 'last', { error: 'go_challenged', status: 403 });
  await g.advance(1000);
  await g.advance(2000);
  await g.advance(4000); // three failed polls
  assert.equal(g.fetches.length, 4);
  const busy = armed(watchId, 'Go is busy. Still watching…');
  assert.deepEqual(u.slice(2), [busy, busy, busy]);
  assert.deepEqual(g.events, [{ type: 'goo_error', userId: 'u', deviceId: 'dev-u', source: 'last', field: 'query', detail: { error: 'Go is busy' } }]);

  g.show('12', 'last', lastSearch('old'));
  await g.advance(8000);
  assert.deepEqual(u.slice(5), [armed(watchId)]);

  g.show('12', 'last', { error: 'go_unreachable' });
  await g.advance(1000); // a new streak logs again
  assert.deepEqual(u.at(-1), armed(watchId, 'Go connection unreachable. Still watching…'));
  assert.deepEqual(g.events.map((e) => [e.type, e.detail.error]), [['goo_error', 'Go is busy'], ['goo_error', 'Go connection unreachable']]);
  assert.equal(g.hub.count('u'), 1);
});

test('error backoff waits 1000, 2000, 4000, 8000, 8000 ms at pollMs 1000, then pollMs after a success', async () => {
  const g = setup();
  g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  await g.arm('u'); // baseline at t=0
  g.show('12', 'last', { error: 'go_unreachable' });
  await g.advance(23_000);
  g.show('12', 'last', lastSearch('old'));
  await g.advance(10_000);
  assert.deepEqual(g.fetches.map((f) => f.at), [0, 1000, 3000, 7000, 15000, 23000, 31000, 32000, 33000]);
});

test('backoff never polls faster than pollMs, read when each poll is scheduled', async () => {
  const g = setup({ pollMs: 10_000 });
  g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  await g.arm('u');
  g.show('12', 'last', { error: 'go_unreachable' });
  await g.advance(30_000); // backoff would be 8000 ms: pollMs 10000 wins
  g.settings.pollMs = 2000;
  await g.advance(18_000); // the poll already scheduled keeps 10000; the next use 2000 with backoff
  g.show('12', 'last', lastSearch('old'));
  await g.advance(10_000);
  assert.deepEqual(g.fetches.map((f) => f.at), [0, 10000, 20000, 30000, 40000, 48000, 56000, 58000]);
});

test('stopAll clears every timer and all state without pushing or logging', async () => {
  const g = setup();
  const a = g.connect('a');
  const b = g.connect('b');
  g.connect('c');
  g.show('12', 'last', lastSearch('old'));
  g.show('34', 'last', lastSearch('old'));
  await g.arm('b', { gooId: '34' });
  g.show('34', 'last', lastSearch('new'));
  await g.advance(1000); // b fired: its value is held
  await g.arm('a');
  await g.arm('c');
  g.hub.detach('c'); // c's grace is running
  const poll = g.hold();
  await g.advance(1000); // the poll on 12 is in flight
  const baseline = g.hold();
  const d = g.connect('d');
  const late = g.arm('d');
  assert.equal(g.timers.size, 4); // b's hold, a's and c's max time, c's grace
  const pushed = a.length + b.length;
  const logged = g.events.length;

  g.hub.stopAll();
  assert.equal(g.timers.size, 0);
  assert.equal(a.length + b.length, pushed);
  assert.deepEqual([g.hub.live(), g.hub.pending('b'), g.hub.watches('a')], [[], [], []]);
  poll.resolve(lastSearch('fresh'));
  baseline.resolve(lastSearch('fresh'));
  assert.deepEqual(await late, DISARMED);
  assert.deepEqual(d, [ARMING]); // the in-flight arm was cancelled silently
  await g.advance(10_000);
  assert.equal(g.timers.size, 0);
  assert.equal(g.events.length, logged);
  assert.deepEqual(g.hub.live(), []);
});

test('a disarm while a poll is in flight: only the remaining subscriber fires, then the poller stops', async () => {
  const g = setup();
  const a = g.connect('a');
  const b = g.connect('b');
  g.show('12', 'last', lastSearch('old'));
  const wa = (await g.arm('a')).watchId;
  await g.arm('b');
  const poll = g.hold();
  await g.advance(1000); // the poll is in flight
  g.hub.disarm('a', 'user', wa);
  poll.resolve(lastSearch('rome')); // new for both baselines
  await settle();
  assert.deepEqual(firedIn(a), []);
  assert.deepEqual(g.hub.pending('a'), []);
  assert.deepEqual(firedIn(b).map((m) => m.value), ['rome']);
  assert.deepEqual(g.hub.live(), []);
  assert.equal(g.timers.size, 1); // only b's hold timer: the poller stopped
  await g.advance(10_000);
  assert.equal(g.fetches.length, 3); // two baselines and the held poll
});

test('a throwing logEvent neither rejects arm() nor stops the poller nor breaks a later arm', async () => {
  const g = setup();
  const u = g.connect('u');
  g.failLog((ev) => ev.type === 'goo_error' || ev.type === 'fire');
  const refused = 'Go connection unreachable. Not armed.';
  g.answerNext({ error: 'go_unreachable' }, { error: 'go_unreachable' }, { error: 'go_unreachable' });
  assert.deepEqual(await g.arm('u'), { ok: false, error: refused, fatal: false }); // its goo_error log throws

  g.show('12', 'last', lastSearch('old'));
  const { watchId } = await g.arm('u');
  g.show('12', 'last', { error: 'go_challenged', status: 403 });
  await g.advance(1000); // logging goo_error throws
  assert.deepEqual(u.at(-1), armed(watchId, 'Go is busy. Still watching…'));
  g.show('12', 'last', lastSearch('rome'));
  await g.advance(2000); // still polling after the backoff; logging the fire throws
  assert.deepEqual(firedIn(u).map((m) => m.value), ['rome']);
  assert.deepEqual(g.hub.pending('u').map((p) => p.value), ['rome']);
  assert.deepEqual(g.events.map((e) => e.type), ['goo_error', 'goo_error', 'fire']); // every log was tried

  await g.arm('u'); // a later arm on the same key, baseline rome
  g.show('12', 'last', lastSearch('oslo'));
  await g.advance(1000);
  assert.deepEqual(firedIn(u).map((m) => m.value), ['rome', 'oslo']);
});

test('getSettings starts throwing mid-watch: polling goes on at the last good pollMs', async () => {
  const g = setup({ pollMs: 2000 });
  const u = g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  await g.arm('u');
  await g.advance(2000);
  g.failSettings(true);
  g.settings.pollMs = 5000; // unreadable while the settings fail
  await g.advance(6000);
  assert.deepEqual(g.fetches.map((f) => f.at), [0, 2000, 4000, 6000, 8000]);
  g.show('12', 'last', lastSearch('rome'));
  await g.advance(2000); // firing reads firedHoldMinutes: the last good 10
  assert.deepEqual(firedIn(u).map((m) => m.value), ['rome']);
  await g.advance(10 * MIN - 1);
  assert.equal(g.hub.pending('u').length, 1);
  await g.advance(1);
  assert.deepEqual(g.hub.pending('u'), []);

  // Unreadable from the start: the hub runs on DEFAULTS (pollMs 1000).
  const h = setup({ pollMs: 3000 });
  h.connect('u');
  h.failSettings(true);
  h.show('12', 'last', lastSearch('old'));
  assert.equal((await h.arm('u')).ok, true);
  await h.advance(2000);
  assert.deepEqual(h.fetches.map((f) => f.at), [0, 1000, 2000]);
});

test('a throw inside a poll is contained and reported: the timer never rejects and the next poll still runs', async (t) => {
  const reported = t.mock.method(console, 'error', () => {});
  const g = setup();
  const u = g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  await g.arm('u');
  g.show('12', 'last', lastSearch('rome'));
  g.failClock(true);
  await g.advance(1000); // this poll throws right after its fetch
  assert.deepEqual(firedIn(u), []);
  assert.deepEqual(reported.mock.calls.map((c) => c.arguments), [['watch hub: poll failed', 'Error', 'clock broke']]); // metadata only
  g.failClock(false);
  await g.advance(1000);
  assert.deepEqual(firedIn(u).map((m) => m.value), ['rome']);
  assert.equal(reported.mock.callCount(), 1); // the good poll reported nothing
});

test('a throwing deliver loses only that push: the value is held and polling goes on', async () => {
  const g = setup();
  g.hub.attach('u', () => { throw new Error('socket gone'); });
  const v = g.connect('v');
  g.show('12', 'last', lastSearch('old'));
  assert.equal((await g.arm('u')).ok, true); // its arming and armed pushes throw
  g.show('12', 'last', lastSearch('rome'));
  assert.equal((await g.arm('v')).ok, true); // v's baseline: rome
  await g.advance(1000); // u fires and its fired push throws
  assert.deepEqual(g.hub.pending('u').map((p) => p.value), ['rome']);
  assert.deepEqual(g.events.map((e) => [e.type, e.userId]), [['fire', 'u']]);
  g.show('12', 'last', lastSearch('oslo'));
  await g.advance(1000); // still polling for v
  assert.deepEqual(firedIn(v).map((m) => m.value), ['oslo']);
});

test('a non-fatal Go error readGo doesn’t recognise is retried at the baseline like a network error, then refused', async () => {
  const cases = [
    ['unknown error', { error: 'Something new' }, 'Something new'],
    ['non-object body', 'Service Unavailable', 'Bad response from Go'], // readGo gives no net for this one
  ];
  for (const [name, answer, error] of cases) {
    const g = setup();
    const u = g.connect('u');
    g.show('12', 'last', answer); // Goo answers this on every fetch
    const refused = `${error}. Not armed.`;
    assert.deepEqual(await g.arm('u'), { ok: false, error: refused, fatal: false }, name);
    assert.equal(g.fetches.length, 3, name);
    assert.deepEqual(u, [ARMING, { type: 'state', state: 'error', detail: refused }], name);
    assert.deepEqual(g.events, [{ type: 'goo_error', userId: 'u', deviceId: 'dev-u', source: 'last', field: 'query', detail: { error } }], name);
    assert.deepEqual(g.hub.live(), [], name);
    assert.equal(g.timers.size, 0, name);
  }
});

test('a baseline that recovers from an unrecognised error arms on the old search, which never fires; a new one does', async () => {
  const g = setup();
  const u = g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  g.answerNext({ error: 'Something new' }); // the first try only
  assert.deepEqual(await g.arm('u'), { ok: true, watchId: 'id1' });
  assert.equal(g.fetches.length, 2); // the second try read the old search
  assert.deepEqual(u, [ARMING, armed('id1')]);
  assert.deepEqual(g.events, []); // recovered within the baseline: nothing to log
  await g.advance(1000); // the same old search
  assert.equal(g.fetches.length, 3);
  assert.deepEqual(firedIn(u), []);
  g.show('12', 'last', lastSearch('rome'));
  await g.advance(1000);
  assert.deepEqual(firedIn(u).map((m) => m.value), ['rome']);
});

// How each way of disarming everything tells the phone, and the why its disarm events carry.
const DISARM_ALL = [
  ['user', (hub) => hub.disarm('u', 'user'), 'user', { type: 'state', state: 'idle', detail: '' }],
  ['kill switch', (hub) => hub.setKillSwitch(true), 'kill_switch', { type: 'state', state: 'error', detail: PAUSED }],
];

test('a disarm or the kill switch with a watch and an arm in flight pushes only the watch’s state', async () => {
  for (const [name, disarmAll, why, told] of DISARM_ALL) {
    const g = setup();
    const u = g.connect('u');
    g.show('12', 'last', lastSearch('old'));
    const { watchId } = await g.arm('u'); // a watch on last
    const baseline = g.hold();
    const arming = g.arm('u', { source: 'last-deleted', field: 'last-deleted' }); // an arm in flight on last-deleted
    disarmAll(g.hub);
    baseline.resolve({ 'last-deleted': 'secret' });
    assert.deepEqual(await arming, DISARMED, name);
    assert.deepEqual(u, [ARMING, armed(watchId), ARMING, { ...told, watchId }], name); // one push, the watch's
    assert.deepEqual(g.events.map((e) => [e.type, e.source, e.detail.why]), [['disarm', 'last', why]], name); // none for the arm
    assert.deepEqual(g.hub.live(), [], name);
  }
});

test('a disarm or the kill switch with two arms in flight and no watch pushes once', async () => {
  for (const [name, disarmAll, , told] of DISARM_ALL) {
    const g = setup();
    const u = g.connect('u');
    const first = g.hold();
    const second = g.hold();
    const arms = [g.arm('u'), g.arm('u', { source: 'last-deleted', field: 'last-deleted' })];
    disarmAll(g.hub);
    first.resolve(lastSearch('old'));
    second.resolve({ 'last-deleted': 'secret' });
    assert.deepEqual(await Promise.all(arms), [DISARMED, DISARMED], name);
    assert.deepEqual(u, [ARMING, ARMING, told], name); // one push for both arms, without a watchId
    assert.deepEqual(g.events, [], name);
    assert.deepEqual(g.hub.live(), [], name);
  }
});

test('disarming one user leaves another user’s arm in flight alone', async () => {
  const g = setup();
  const u = g.connect('u');
  const w = g.connect('w');
  const mine = g.hold();
  const theirs = g.hold();
  const uArm = g.arm('u');
  const wArm = g.arm('w');
  g.hub.disarm('u', 'user');
  mine.resolve(lastSearch('old'));
  theirs.resolve(lastSearch('old'));
  assert.deepEqual(await uArm, DISARMED);
  assert.deepEqual(await wArm, { ok: true, watchId: 'id1' });
  assert.deepEqual(u, [ARMING, { type: 'state', state: 'idle', detail: '' }]);
  assert.deepEqual(w, [ARMING, armed('id1')]); // told nothing about u's disarm
});

test('a re-arm replaces the old watch as it starts, so a re-arm that fails leaves no watch on that source', async () => {
  const errorState = (detail) => ({ type: 'state', state: 'error', detail });
  const unreachable = 'Go connection unreachable. Not armed.';
  const cases = [
    ['fatal', (g) => { g.show('12', 'last', { error: 'Invalid goo_id or PRO status required' }); return g.arm('u'); },
      { ok: false, error: NOT_PRO, fatal: true }, errorState(NOT_PRO)],
    ['non-fatal after 3 tries', (g) => { g.show('12', 'last', { error: 'go_unreachable' }); return g.arm('u'); },
      { ok: false, error: unreachable, fatal: false }, errorState(unreachable)],
    ['stored kill switch', async (g) => {
      const baseline = g.hold();
      const rearm = g.arm('u');
      g.settings.killSwitch = true; // switched on while the baseline was in flight
      baseline.resolve(lastSearch('old'));
      const result = await rearm;
      g.settings.killSwitch = false;
      return result;
    }, { ok: false, error: PAUSED, fatal: false }, errorState(PAUSED)],
    ['cancelled', async (g) => {
      const baseline = g.hold();
      const rearm = g.arm('u');
      g.hub.disarm('u', 'user'); // the old watch is already gone: only the arm is cancelled
      baseline.resolve(lastSearch('old'));
      return rearm;
    }, DISARMED, { type: 'state', state: 'idle', detail: '' }],
  ];
  for (const [name, rearm, result, told] of cases) {
    const g = setup();
    const u = g.connect('u');
    g.show('12', 'last', lastSearch('old'));
    const first = (await g.arm('u')).watchId;
    assert.deepEqual(await rearm(g), result, name);
    assert.deepEqual(u, [ARMING, armed(first), ARMING, told], name); // nothing pushed for the replaced watch
    assert.deepEqual(g.hub.live(), [], name);
    assert.deepEqual(g.disarms(), [], name); // replaced silently
    g.show('12', 'last', lastSearch('rome'));
    await g.advance(10_000);
    assert.deepEqual(firedIn(u), [], name); // the old watch can't fire
    assert.equal(g.timers.size, 0, name);
  }
});

test('a search that lands during a re-arm’s baseline is printed once, by the new watch', async () => {
  const g = setup();
  const u = g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  await g.arm('u'); // W1, baseline 'old'
  const baseline = g.hold();
  const rearm = g.arm('u'); // the re-arm starts: W1 goes now
  const during = g.hub.live();
  g.show('12', 'last', lastSearch('paris')); // a new search lands while the baseline is in flight
  await g.advance(1000);
  baseline.resolve(lastSearch('old')); // read before the search landed
  assert.equal((await rearm).ok, true); // W2, baseline 'old'
  await g.advance(1000); // W2's first poll
  assert.deepEqual(firedIn(u).map((m) => m.value), ['paris']); // printed once, by W2
  await g.advance(10_000);
  assert.deepEqual(firedIn(u).map((m) => m.value), ['paris']);
  assert.deepEqual(during, []); // no watch while the re-arm's baseline was in flight
  assert.equal(g.fetches.length, 3); // W1's baseline, W2's baseline, W2's first poll
});

test('a re-arm on another gooId stops the old poller and starts one for the new gooId', async () => {
  const g = setup();
  const u = g.connect('u');
  g.show('a', 'last', lastSearch('old'));
  g.show('b', 'last', lastSearch('old b'));
  await g.arm('u', { gooId: 'a' });
  await g.advance(1000); // one poll of a
  const second = (await g.arm('u', { gooId: 'b' })).watchId;
  assert.deepEqual(g.hub.live(), [{ userId: 'u', gooId: 'b', source: 'last', field: 'query', armedAt: 1000, subscribers: 1 }]);
  assert.deepEqual(g.fetches.map((f) => f.gooId), ['a', 'a', 'b']);
  await g.advance(3000);
  assert.deepEqual(g.fetches.slice(3).map((f) => [f.gooId, f.at]), [['b', 2000], ['b', 3000], ['b', 4000]]); // none for a
  g.show('b', 'last', lastSearch('paris'));
  await g.advance(1000);
  assert.deepEqual(firedIn(u), [{ type: 'fired', id: 'id3', value: 'paris', source: 'last', field: 'query' }]);
  assert.deepEqual(u.filter((m) => m.watchId === second).map((m) => m.state), ['armed']);
});

test('a deliver that disarms the next subscriber or stops the hub mid-poll: no fire, push or hold timer for a removed watch', async () => {
  const cases = [
    ['disarm', (hub) => hub.disarm('b', 'user'), (wb) => [{ type: 'state', state: 'idle', detail: '', watchId: wb }], 1, [['disarm', 'b'], ['fire', 'a']]],
    ['stopAll', (hub) => hub.stopAll(), () => [], 0, [['fire', 'a']]],
  ];
  for (const [name, reenter, bTail, timers, events] of cases) {
    const g = setup();
    const a = [];
    g.hub.attach('a', (m) => { a.push(m); if (m.type === 'fired') reenter(g.hub); });
    const b = g.connect('b');
    g.show('12', 'last', lastSearch('old'));
    await g.arm('a'); // a subscribed first, so the poll reaches a first
    const wb = (await g.arm('b')).watchId;
    g.show('12', 'last', lastSearch('rome'));
    await g.advance(1000); // a fires, and its deliver removes b's watch mid-loop
    assert.deepEqual(firedIn(a).map((m) => m.value), ['rome'], name);
    assert.deepEqual(b, [ARMING, armed(wb), ...bTail(wb)], name); // no fired for b
    assert.deepEqual(g.hub.pending('b'), [], name);
    assert.equal(g.timers.size, timers, name); // a's hold timer at most: none for b, none at all after stopAll
    assert.deepEqual(g.events.map((e) => [e.type, e.userId]), events, name);
    assert.deepEqual(g.hub.live(), [], name);
    const n = g.fetches.length;
    await g.advance(10_000);
    assert.equal(g.fetches.length, n, name); // the poller stopped
  }
});

test('disarm with an unknown reason throws before changing anything', async () => {
  const g = setup();
  const u = g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  const { watchId } = await g.arm('u');
  const baseline = g.hold();
  const arming = g.arm('u', { source: 'last-deleted', field: 'last-deleted' });
  for (const why of ['bogus', 'constructor', undefined]) {
    assert.throws(() => g.hub.disarm('u', why), { name: 'TypeError', message: 'unknown disarm reason' });
    assert.throws(() => g.hub.disarm('u', why, watchId), { name: 'TypeError', message: 'unknown disarm reason' });
  }
  baseline.resolve({ 'last-deleted': 'secret' });
  assert.equal((await arming).ok, true); // the arm in flight was not cancelled
  assert.deepEqual(g.hub.watches('u').map((w) => w.source), ['last', 'last-deleted']);
  assert.deepEqual(u.filter((m) => m.state === 'idle' || m.state === 'error'), []); // nothing pushed
  assert.deepEqual(g.events, []);
});

test('a re-arm refused by the kill switch as it starts changes nothing: the old watch stays', async () => {
  const g = setup();
  const u = g.connect('u');
  g.show('12', 'last', lastSearch('old'));
  const first = (await g.arm('u')).watchId;
  g.settings.killSwitch = true; // the stored kill switch, seen as the re-arm starts
  assert.deepEqual(await g.arm('u'), { ok: false, error: PAUSED, fatal: false });
  assert.equal(g.fetches.length, 1); // refused before any fetch
  assert.deepEqual(u, [ARMING, armed(first), { type: 'state', state: 'error', detail: PAUSED }]);
  assert.deepEqual(g.hub.watches('u').map((w) => w.watchId), [first]); // removed only once the check passes
});
