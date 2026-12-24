import test from 'node:test';
import assert from 'node:assert/strict';
import { createGooFetcher } from '../server/goo.js';
import { GO_PATHS } from '../src/integrations/goSources.js';

const UA = 'partner-ua-secret';
const ORIGIN = 'https://goo.example';

function upstream(responses) {
  const calls = [];
  const fetchFn = async (url, opts) => {
    calls.push({ url, opts });
    const r = typeof responses === 'function' ? responses(url, calls.length) : responses;
    if (r instanceof Error) throw r;
    return {
      status: r.status ?? 200,
      headers: { get: (k) => (r.headers || {})[k.toLowerCase()] ?? null },
      text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {})),
    };
  };
  return { calls, fetchFn };
}

function make(u, extra = {}) {
  const seen = [];
  const goo = createGooFetcher({ fetchFn: u.fetchFn, origin: ORIGIN, userAgent: UA, onCall: (c) => seen.push(c), ...extra });
  return { goo, seen };
}

const challenge = { status: 403, headers: { 'content-type': 'text/html' }, body: '<html>challenge</html>' };

test('sends partner UA, accept json, manual redirect to origin + path', async () => {
  const u = upstream({ body: { query: 'x' } });
  const { goo, seen } = make(u);
  assert.deepEqual(await goo.fetchSource('last', '99999'), { query: 'x' });
  assert.equal(u.calls.length, 1);
  assert.equal(u.calls[0].url, ORIGIN + GO_PATHS.last('99999'));
  assert.equal(u.calls[0].opts.headers['user-agent'], UA);
  assert.equal(u.calls[0].opts.headers.accept, 'application/json');
  assert.equal(u.calls[0].opts.redirect, 'manual');
  assert.ok(u.calls[0].opts.signal);
  assert.deepEqual(seen, [{ ok: true, challenge: false }]);
});

test('every source builds its path', async () => {
  for (const key of Object.keys(GO_PATHS)) {
    const u = upstream({ body: {} });
    await make(u).goo.fetchSource(key, 'abc_1-2');
    assert.equal(u.calls[0].url, ORIGIN + GO_PATHS[key]('abc_1-2'));
  }
});

test('trailing slashes on origin are stripped', async () => {
  const u = upstream({ body: {} });
  await make(u, { origin: ORIGIN + '//' }).goo.fetchSource('last', '1');
  assert.equal(u.calls[0].url, ORIGIN + '/api/last/1');
});

test('redirect is reported, not followed', async () => {
  const u = upstream({ status: 302, headers: { location: 'https://evil.example/' }, body: '' });
  const { goo, seen } = make(u);
  assert.deepEqual(await goo.fetchSource('last', '1'), { error: 'go_redirected', status: 302 });
  assert.equal(u.calls.length, 1);
  assert.deepEqual(seen, [{ ok: false, challenge: false }]);
});

test('Go error JSON passes through as-is', async () => {
  const u = upstream({ status: 404, body: { error: 'Invalid goo_id' } });
  const { goo, seen } = make(u);
  assert.deepEqual(await goo.fetchSource('last', '1'), { error: 'Invalid goo_id' });
  assert.deepEqual(seen, [{ ok: false, challenge: false }]);
});

test('a challenge is retried once and the JSON returned', async () => {
  const u = upstream((url, n) => (n === 1 ? challenge : { body: { query: 'ok' } }));
  const { goo, seen } = make(u);
  assert.deepEqual(await goo.fetchSource('last', '1'), { query: 'ok' });
  assert.equal(u.calls.length, 2);
  assert.deepEqual(seen, [{ ok: false, challenge: true }, { ok: true, challenge: false }]);
});

test('cf-mitigated header counts as a challenge', async () => {
  const u = upstream((url, n) => (n === 1 ? { status: 200, headers: { 'cf-mitigated': 'challenge' }, body: '' } : { body: { a: 1 } }));
  assert.deepEqual(await make(u).goo.fetchSource('last', '1'), { a: 1 });
  assert.equal(u.calls.length, 2);
});

test('a persistent challenge gives go_challenged after two attempts', async () => {
  const u = upstream(challenge);
  const { goo, seen } = make(u);
  assert.deepEqual(await goo.fetchSource('last', '1'), { error: 'go_challenged', status: 403 });
  assert.equal(u.calls.length, 2);
  assert.deepEqual(seen, [{ ok: false, challenge: true }, { ok: false, challenge: true }]);
});

test('network failure gives go_unreachable', async () => {
  const u = upstream(new Error('ECONNRESET'));
  const { goo, seen } = make(u);
  assert.deepEqual(await goo.fetchSource('last', '1'), { error: 'go_unreachable' });
  assert.deepEqual(seen, [{ ok: false, challenge: false }]);
});

test('200 with an HTML body gives go_bad_json', async () => {
  const u = upstream({ status: 200, headers: { 'content-type': 'text/html' }, body: '<html>hi</html>' });
  const { goo, seen } = make(u);
  assert.deepEqual(await goo.fetchSource('last', '1'), { error: 'go_bad_json', status: 200 });
  assert.deepEqual(seen, [{ ok: false, challenge: false }]);
});

test('500 with non-JSON gives go_bad_json with the status', async () => {
  const u = upstream({ status: 500, body: 'boom' });
  assert.deepEqual(await make(u).goo.fetchSource('last', '1'), { error: 'go_bad_json', status: 500 });
});

test('unknown source or bad id throws and makes no call', async () => {
  const u = upstream({ body: {} });
  const { goo } = make(u);
  await assert.rejects(() => goo.fetchSource('live-text', '1'), TypeError);
  await assert.rejects(() => goo.fetchSource('last', '../x'), TypeError);
  await assert.rejects(() => goo.fetchSource('last', ''), TypeError);
  await assert.rejects(() => goo.fetchSource('last', 'a/b'), TypeError);
  assert.equal(u.calls.length, 0);
});

test('onCall is optional', async () => {
  const u = upstream({ body: {} });
  const goo = createGooFetcher({ fetchFn: u.fetchFn, origin: ORIGIN, userAgent: UA });
  assert.deepEqual(await goo.fetchSource('last', '1'), {});
});
