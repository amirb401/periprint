import test from 'node:test';
import assert from 'node:assert/strict';
import { createGoGateway } from '../gateway/gateway.js';

const SECRET = 's3cret-s3cret-s3cret';
const auth = { 'x-gateway-secret': SECRET };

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

const gw = (u, extra = {}) => createGoGateway({ fetchFn: u.fetchFn, secret: SECRET, ...extra });
const body = (r) => JSON.parse(r.body);

test('health check needs no secret and never calls Go', async () => {
  const u = upstream({ body: {} });
  const r = await gw(u).handle({ method: 'GET', path: '/healthz', headers: {} });
  assert.equal(r.status, 200);
  assert.equal(u.calls.length, 0);
});

test('fails closed: no configured secret refuses everything but health', async () => {
  const u = upstream({ body: {} });
  const g = createGoGateway({ fetchFn: u.fetchFn, secret: '' });
  assert.equal((await g.handle({ method: 'GET', path: '/go/last/99999', headers: { 'x-gateway-secret': '' } })).status, 503);
  assert.equal(u.calls.length, 0);
});

test('wrong or missing secret is 401', async () => {
  const u = upstream({ body: {} });
  const g = gw(u);
  assert.equal((await g.handle({ method: 'GET', path: '/go/last/99999', headers: {} })).status, 401);
  assert.equal((await g.handle({ method: 'GET', path: '/go/last/99999', headers: { 'x-gateway-secret': 'nope' } })).status, 401);
  assert.equal(u.calls.length, 0);
});

test('maps each source to the documented 11q.co endpoint and passes JSON through', async () => {
  const u = upstream({ body: { query: 'PrintTest1', 'first-word': 'PrintTest1', 'last-word': 'PrintTest1' } });
  const g = gw(u);
  const want = {
    last: 'https://11q.co/api/last/99999',
    'last-deleted': 'https://11q.co/pro-api/99999/last-deleted',
    autofill: 'https://11q.co/pro-api/99999/autofill',
    'last-bd': 'https://11q.co/pro-api/99999/last-bd',
    'last-deleted-bd': 'https://11q.co/pro-api/99999/last-deleted-bd',
    'live-text': 'https://11q.co/api/live-text/99999',
  };
  for (const [src, url] of Object.entries(want)) {
    const r = await g.handle({ method: 'GET', path: `/go/${src}/99999`, headers: auth });
    assert.equal(r.status, 200);
    assert.equal(body(r).query, 'PrintTest1');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(u.calls.at(-1).url, url);
    assert.equal(u.calls.at(-1).opts.redirect, 'manual');
  }
});

test('ignores query string (cache-buster) and rejects bad paths, ids and methods', async () => {
  const u = upstream({ body: { query: 'x' } });
  const g = gw(u);
  assert.equal((await g.handle({ method: 'GET', path: '/go/last/12?t=123', headers: auth })).status, 200);
  assert.equal(u.calls[0].url, 'https://11q.co/api/last/12');
  for (const p of ['/go/nope/12', '/go/last/bad%20id', '/go/last/12/extra', '/go/last/', '/other']) {
    assert.equal((await g.handle({ method: 'GET', path: p, headers: auth })).status, 404, p);
  }
  assert.equal((await g.handle({ method: 'POST', path: '/go/last/12', headers: auth })).status, 405);
  assert.equal(u.calls.length, 1);
});

test('a redirect from Go is reported, not followed', async () => {
  const u = upstream({ status: 302, headers: { location: 'https://www.youtube.com/watch?v=x' }, body: '<html>' });
  const r = await gw(u).handle({ method: 'GET', path: '/go/last/1', headers: auth });
  assert.equal(r.status, 502);
  assert.equal(body(r).error, 'go_redirected');
});

test('Go errors keep their status and body (e.g. PRO required)', async () => {
  const u = upstream({ status: 403, body: { error: 'Invalid goo_id or PRO status required' } });
  const r = await gw(u).handle({ method: 'GET', path: '/go/autofill/1', headers: auth });
  assert.equal(r.status, 403);
  assert.match(body(r).error, /PRO/);
});

const challenge = { status: 403, headers: { 'content-type': 'text/html; charset=UTF-8', 'cf-mitigated': 'challenge' }, body: '<title>Just a moment...</title>' };

test('a Cloudflare challenge is retried once and the real answer returned', async () => {
  const u = upstream((url, n) => (n === 1 ? challenge : { body: { query: 'PrintTest1' } }));
  const r = await gw(u).handle({ method: 'GET', path: '/go/last/99999', headers: auth });
  assert.equal(r.status, 200);
  assert.equal(body(r).query, 'PrintTest1');
  assert.equal(u.calls.length, 2);
});

test('a challenge that persists becomes go_challenged, never HTML', async () => {
  const u = upstream({ ...challenge, headers: { 'content-type': 'text/html' } }); // HTML 403 without the header
  const r = await gw(u).handle({ method: 'GET', path: '/go/last/99999', headers: auth });
  assert.equal(r.status, 502);
  assert.equal(body(r).error, 'go_challenged');
  assert.equal(u.calls.length, 2);
});

test('network failure is go_unreachable', async () => {
  const u = upstream(new Error('boom'));
  const r = await gw(u).handle({ method: 'GET', path: '/go/last/1', headers: auth });
  assert.equal(r.status, 502);
  assert.equal(body(r).error, 'go_unreachable');
});

test('same ID within the reuse window: one upstream call; different IDs never share', async () => {
  let t = 1000;
  const u = upstream((url) => ({ body: { query: url.split('/').pop() } }));
  const g = gw(u, { now: () => t, reuseMs: 300 });
  const [a, b] = await Promise.all([
    g.handle({ method: 'GET', path: '/go/last/111', headers: auth }),
    g.handle({ method: 'GET', path: '/go/last/111', headers: auth }),
  ]);
  assert.equal(u.calls.length, 1);
  assert.equal(body(a).query, '111');
  assert.equal(body(b).query, '111');
  const c = await g.handle({ method: 'GET', path: '/go/last/222', headers: auth });
  assert.equal(body(c).query, '222');
  assert.equal(u.calls.length, 2);
  t += 301; // window over: fresh call
  await g.handle({ method: 'GET', path: '/go/last/111', headers: auth });
  assert.equal(u.calls.length, 3);
});

test('caps concurrent upstream calls', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const fetchFn = async () => { await gate; return { status: 200, headers: { get: () => null }, text: async () => '{}' }; };
  const g = createGoGateway({ fetchFn, secret: SECRET, maxInFlight: 2 });
  const p1 = g.handle({ method: 'GET', path: '/go/last/1', headers: auth });
  const p2 = g.handle({ method: 'GET', path: '/go/last/2', headers: auth });
  const r3 = await g.handle({ method: 'GET', path: '/go/last/3', headers: auth });
  assert.equal(r3.status, 503);
  release();
  assert.equal((await p1).status, 200);
  assert.equal((await p2).status, 200);
});
