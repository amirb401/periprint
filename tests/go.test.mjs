import test from 'node:test';
import assert from 'node:assert/strict';
import { GoWatcher, readGo, goUrl, fieldsFor, defaultFieldFor, GO_SOURCES } from '../src/integrations/go.js';

// Manual clock: timers run only when we call flush().
function harness(responses) {
  const timers = [];
  const calls = [];
  let i = 0;
  const fetchFn = async (url) => {
    calls.push(url);
    const r = typeof responses === 'function' ? responses(i++, url) : responses[Math.min(i++, responses.length - 1)];
    if (r instanceof Error) throw r;
    return { ok: true, status: 200, json: async () => r };
  };
  const w = new GoWatcher({
    fetchFn, base: 'https://x.test/', pollMs: 1000,
    setTimer: (fn) => { const t = { fn }; timers.push(t); return t; },
    clearTimer: (t) => { const k = timers.indexOf(t); if (k >= 0) timers.splice(k, 1); },
  });
  const states = [];
  w.onState = (s) => states.push(s);
  const fired = [];
  w.onFire = (v) => { fired.push(v); };
  const flush = async (n = 1) => {
    for (let k = 0; k < n; k++) {
      // skip abort timers (they belong to fetchOnce and are cleared on completion)
      const t = timers.shift();
      if (!t) return;
      await t.fn();
    }
  };
  return { w, calls, states, fired, flush, timers };
}

test('goUrl builds the proxy path', () => {
  assert.equal(goUrl('https://a.b/', 'last-bd', 'ab_1'), 'https://a.b/go/last-bd/ab_1');
  assert.equal(goUrl('', 'last', '12'), '/go/last/12');
});

test('readGo: empty state, PRO error, values', () => {
  assert.deepEqual(readGo('last', { error: 'No last query for 12' }), { sig: '', value: '', error: '', fatal: false });
  const pro = readGo('autofill', { error: 'Invalid goo_id or PRO status required' });
  assert.equal(pro.fatal, true);
  assert.match(pro.error, /PRO/);
  const r = readGo('last', { query: 'breaking bad season 6', 'first-word': 'breaking', 'last-word': '6' }, 'last-word');
  assert.equal(r.sig, 'breaking bad season 6');
  assert.equal(r.value, '6');
  assert.equal(readGo('last-bd', { query: 'will arnett', bdOrQuery: '04/05/1970' }).value, '04/05/1970');
});

test('every source has fields and a default', () => {
  for (const k of Object.keys(GO_SOURCES)) {
    assert.ok(fieldsFor(k).length > 0);
    assert.equal(defaultFieldFor(k), fieldsFor(k)[0].key);
  }
});

test('arm ignores the existing search and fires once on a new one', async () => {
  const h = harness([
    { query: 'old search', 'first-word': 'old', 'last-word': 'search' }, // baseline
    { query: 'old search', 'first-word': 'old', 'last-word': 'search' },
    { query: 'paris', 'first-word': 'paris', 'last-word': 'paris' },
    { query: 'london', 'first-word': 'london', 'last-word': 'london' },
  ]);
  assert.equal(await h.w.arm({ gooId: '12', source: 'last', field: 'query' }), true);
  assert.equal(h.w.state, 'armed');
  assert.match(h.calls[0], /^https:\/\/x.test\/go\/last\/12\?t=\d+$/);
  await h.flush(); // same as baseline
  assert.deepEqual(h.fired, []);
  await h.flush(); // new
  assert.deepEqual(h.fired, ['paris']);
  assert.equal(h.w.state, 'fired');
  await h.flush(3); // disarmed: nothing scheduled
  assert.deepEqual(h.fired, ['paris']);
});

test('arm from an empty Goo ("No last query") fires on the first search', async () => {
  const h = harness([{ error: 'No last query for 7' }, { query: 'cat', 'first-word': 'cat', 'last-word': 'cat' }]);
  await h.w.arm({ gooId: '7', source: 'last', field: 'first-word' });
  await h.flush();
  assert.deepEqual(h.fired, ['cat']);
});

test('settle: birthday sources wait for two identical polls', async () => {
  const h = harness([
    { query: 'x', bd: '', bdOrQuery: 'x' },
    { query: 'will arnett', bd: '', bdOrQuery: 'will arnett' },
    { query: 'will arnett', bd: '04/05/1970', bdOrQuery: '04/05/1970' },
    { query: 'will arnett', bd: '04/05/1970', bdOrQuery: '04/05/1970' },
  ]);
  await h.w.arm({ gooId: '1', source: 'last-bd', field: 'bdOrQuery' });
  await h.flush(); // new but unsettled
  await h.flush(); // value changed: still unsettled
  assert.deepEqual(h.fired, []);
  await h.flush(); // stable
  assert.deepEqual(h.fired, ['04/05/1970']);
});

test('PRO error on arm refuses to arm', async () => {
  const h = harness([{ error: 'Invalid goo_id or PRO status required' }]);
  assert.equal(await h.w.arm({ gooId: '1', source: 'autofill', field: 'Name' }), false);
  assert.equal(h.w.state, 'error');
});

test('network errors while armed keep watching, then fire', async () => {
  const h = harness([{ query: 'a' }, new Error('offline'), new Error('offline'), { query: 'b', 'first-word': 'b', 'last-word': 'b' }]);
  await h.w.arm({ gooId: '1', source: 'last', field: 'query' });
  await h.flush();
  assert.equal(h.w.state, 'armed');
  assert.match(h.w.detail, /Still watching/);
  await h.flush(2);
  assert.deepEqual(h.fired, ['b']);
});

test('baseline network failure does not arm', async () => {
  const h = harness([new Error('offline')]);
  assert.equal(await h.w.arm({ gooId: '1' }), false);
  assert.equal(h.w.state, 'error');
});

test('bad Goo ID and disarm', async () => {
  const h = harness([{ query: 'a' }]);
  assert.equal(await h.w.arm({ gooId: 'bad id!' }), false);
  await h.w.arm({ gooId: 'ok', source: 'last' });
  h.w.disarm();
  assert.equal(h.w.state, 'idle');
  await h.flush(3);
  assert.deepEqual(h.fired, []);
});

test('an HTML answer (site without the /go proxy) is a clear, fatal error', async () => {
  const w = new GoWatcher({ fetchFn: async () => ({ ok: true, status: 200, headers: { get: () => 'text/html; charset=utf-8' }, json: async () => { throw new Error('x'); } }) });
  const r = await w.fetchOnce('last', '8', 'query');
  assert.equal(r.fatal, true);
  assert.match(r.error, /no Go connection/);
});

test('gateway hiccups (challenge, unreachable) are temporary, not fatal', () => {
  for (const error of ['go_challenged', 'go_gateway_unreachable', 'go_unreachable']) {
    const r = readGo('last', { error });
    assert.equal(r.fatal, false, error);
    assert.equal(r.net, true, error);
    assert.ok(r.error, error);
  }
  assert.equal(readGo('last', { error: 'go_gateway_missing' }).fatal, true);
});

test('a Go redirect reported by the proxy is fatal with a clear message', () => {
  const r = readGo('last', { error: 'go_redirected', status: 302, location: 'https://www.youtube.com/watch?v=x' });
  assert.equal(r.fatal, true);
  assert.match(r.error, /refused/);
});
