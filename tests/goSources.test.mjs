import test from 'node:test';
import assert from 'node:assert/strict';
import { GO_PATHS, GO_SOURCES, fieldsFor, defaultFieldFor, readGo, sourceKey, fieldKey } from '../src/integrations/goSources.js';

test('sourceKey and fieldKey: an unknown source is last, a field the source lacks is its default', () => {
  assert.equal(sourceKey('autofill'), 'autofill');
  assert.equal(sourceKey('last-deleted-bd'), 'last-deleted-bd');
  for (const bad of ['nope', 'constructor', '__proto__', '', undefined, null, 5, ['autofill']]) {
    assert.equal(sourceKey(bad), 'last', String(bad));
  }
  assert.equal(fieldKey('autofill', 'Email'), 'Email');
  assert.equal(fieldKey('autofill', 'query'), 'Name'); // not one of autofill's fields
  assert.equal(fieldKey('last-bd', 'bd'), 'bd');
  for (const bad of [undefined, null, 7, '', 'Query']) assert.equal(fieldKey('last', bad), 'query', String(bad));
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

test('gateway hiccups (challenge, unreachable) are temporary, not fatal', () => {
  for (const error of ['go_challenged', 'go_gateway_unreachable', 'go_unreachable']) {
    const r = readGo('last', { error });
    assert.equal(r.fatal, false, error);
    assert.equal(r.net, true, error);
    assert.ok(r.error, error);
  }
  assert.equal(readGo('last', { error: 'go_gateway_missing' }).fatal, true);
});

test('go_bad_json is a temporary network-class error', () => {
  const r = readGo('last', { error: 'go_bad_json', status: 500 });
  assert.equal(r.error, 'Bad response from Go');
  assert.equal(r.fatal, false);
  assert.equal(r.net, true);
});

test('a Go redirect reported by the proxy is fatal with a clear message', () => {
  const r = readGo('last', { error: 'go_redirected', status: 302, location: 'https://www.youtube.com/watch?v=x' });
  assert.equal(r.fatal, true);
  assert.match(r.error, /refused/);
});

test('GO_PATHS matches the documented Go endpoints', () => {
  assert.equal(GO_PATHS.last('12'), '/api/last/12');
  assert.equal(GO_PATHS['last-deleted']('12'), '/pro-api/12/last-deleted');
  assert.equal(GO_PATHS.autofill('12'), '/pro-api/12/autofill');
  assert.equal(GO_PATHS['last-bd']('12'), '/pro-api/12/last-bd');
  assert.equal(GO_PATHS['last-deleted-bd']('12'), '/pro-api/12/last-deleted-bd');
  assert.equal('live-text' in GO_PATHS, false);
});

test('every GO_SOURCES key has a path', () => {
  for (const k of Object.keys(GO_SOURCES)) assert.equal(typeof GO_PATHS[k], 'function', k);
});
