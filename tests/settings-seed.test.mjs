import test from 'node:test';
import assert from 'node:assert/strict';
import { applyDevSeed, isDevSite, DEV_SEED } from '../src/core/devSeed.js';
import { readFileSync } from 'node:fs';

// DEFAULTS keys, read from the source (settings.js needs a browser to import).
const src = readFileSync(new URL('../src/ui/settings.js', import.meta.url), 'utf8');
const body = src.slice(src.indexOf('DEFAULTS = Object.freeze({'), src.indexOf('});', src.indexOf('DEFAULTS = Object.freeze({')));
const DEFAULTS = Object.fromEntries([...body.matchAll(/^\s+(\w+):/gm)].map((m) => [m[1], true]));

test('dev seed: only on the dev host, once', () => {
  assert.equal(isDevSite('periprint-dev.blizovsky37.workers.dev'), true);
  assert.equal(isDevSite('periprint.blizovsky37.workers.dev'), false);
  const stale = { font: 'gloria', tearGapMm: 10, relayRoom: 'abc' };
  const prod = applyDevSeed(stale, 'periprint.blizovsky37.workers.dev');
  assert.equal(prod, stale); // production untouched
  const dev = applyDevSeed(stale, 'periprint-dev.blizovsky37.workers.dev');
  assert.equal(dev.font, 'caveat');
  assert.equal(dev.tearGapMm, 8);
  assert.equal(dev.relayRoom, 'abc'); // pairing kept
  // later edits on dev survive reloads
  const edited = { ...dev, font: 'kalam' };
  assert.equal(applyDevSeed(edited, 'periprint-dev.blizovsky37.workers.dev').font, 'kalam');
});

test('dev seed: every key is a real setting', () => {
  for (const k of Object.keys(DEV_SEED)) assert.ok(k in DEFAULTS, k);
});
