import test from 'node:test';
import assert from 'node:assert/strict';
import { writeSettings } from '../server/repo/settings.js';
import { openDb } from '../server/db.js';
import { DEFAULTS, USER_OVERRIDABLE, getSettings, updateSettings, effectiveLimits } from '../server/settings.js';
import { createLimiter } from '../server/limits.js';

test('getSettings returns defaults, then stored overrides', () => {
  const db = openDb();
  assert.deepEqual(getSettings(db), DEFAULTS);
  assert.equal(updateSettings(db, { pollMs: 1500 }).ok, true);
  assert.equal(getSettings(db).pollMs, 1500);
  assert.equal(getSettings(db).maxWatches, DEFAULTS.maxWatches);
});

test('updateSettings validates and is all-or-nothing', () => {
  const db = openDb();
  const r = updateSettings(db, { pollMs: 999 });
  assert.equal(r.ok, false);
  assert.match(r.error, /pollMs/);
  assert.equal(updateSettings(db, { pollMs: 500 }).ok, false);
  assert.equal(updateSettings(db, { foo: 1 }).ok, false);
  assert.match(updateSettings(db, { foo: 1 }).error, /foo/);
  assert.equal(updateSettings(db, { maxWatches: 0 }).ok, false);
  assert.equal(updateSettings(db, { maxWatches: 1.5 }).ok, false);
  assert.equal(updateSettings(db, { maxWatches: '2' }).ok, false);
  assert.equal(updateSettings(db, { killSwitch: 1 }).ok, false);
  assert.equal(updateSettings(db, { storeValues: 'yes' }).ok, false);
  const mixed = updateSettings(db, { maxWatches: 3, pollMs: 10 });
  assert.equal(mixed.ok, false);
  assert.equal(getSettings(db).maxWatches, DEFAULTS.maxWatches);
  const ok = updateSettings(db, { killSwitch: true, storeValues: false, maxWatches: 3 });
  assert.equal(ok.ok, true);
  assert.equal(ok.settings.killSwitch, true);
  assert.equal(ok.settings.maxWatches, 3);
});

test('effectiveLimits applies only valid overridable keys', () => {
  const e = effectiveLimits(DEFAULTS, { armsPerHour: 5, pollMs: 10 });
  assert.equal(e.armsPerHour, 5);
  assert.equal('pollMs' in e, false);
  assert.deepEqual(Object.keys(e).sort(), [...USER_OVERRIDABLE].sort());
  assert.equal(effectiveLimits(DEFAULTS, null).maxWatches, DEFAULTS.maxWatches);
  assert.equal(effectiveLimits(DEFAULTS, undefined).armsPerHour, DEFAULTS.armsPerHour);
  const bad = effectiveLimits(DEFAULTS, { maxWatches: 0, armsPerHour: 2.5, peeksPerMinute: '9' });
  assert.equal(bad.maxWatches, DEFAULTS.maxWatches);
  assert.equal(bad.armsPerHour, DEFAULTS.armsPerHour);
  assert.equal(bad.peeksPerMinute, DEFAULTS.peeksPerMinute);
});

test('limiter slides its window and refused hits are not recorded', () => {
  let t = 0;
  const l = createLimiter(() => t);
  assert.ok(l.hit('k', 3, 1000) && l.hit('k', 3, 1000) && l.hit('k', 3, 1000));
  assert.equal(l.hit('k', 3, 1000), false);
  t = 999;
  assert.equal(l.hit('k', 3, 1000), false);
  t = 1000;
  assert.equal(l.hit('k', 3, 1000), true);
  assert.equal(l.hit('other', 1, 1000), true);
});

test('limiter does not record refused hits', () => {
  let t = 0;
  const l = createLimiter(() => t);
  assert.equal(l.hit('k', 3, 1000), true);
  t = 600;
  assert.equal(l.hit('k', 3, 1000), true);
  assert.equal(l.hit('k', 3, 1000), true);
  t = 900;
  assert.equal(l.hit('k', 3, 1000), false);
  t = 1000;
  assert.equal(l.hit('k', 3, 1000), true);
});

test('limiter sweeps quiet keys', () => {
  let t = 0;
  const l = createLimiter(() => t);
  l.hit('quiet', 1, 1000);
  assert.equal(l.size(), 1);
  t = 30_000;
  l.hit('other', 1, 1000);
  assert.equal(l.size(), 2); // under 60 s since start: no sweep yet
  t = 61_000;
  l.hit('third', 1, 1000);
  assert.equal(l.size(), 1); // quiet and other swept, third live
});

test('timer-derived settings are capped', () => {
  const db = openDb();
  for (const [k, v] of [['pollMs', 2 ** 31], ['graceSeconds', 2147484], ['maxArmMinutes', 35792], ['firedHoldMinutes', 35792]]) {
    const r = updateSettings(db, { [k]: v });
    assert.equal(r.ok, false);
    assert.match(r.error, new RegExp(k));
  }
  assert.equal(updateSettings(db, { maxWatches: 2 ** 60 }).ok, false);
  const atCap = { pollMs: 2147483647, graceSeconds: 2147483, maxArmMinutes: 35791, firedHoldMinutes: 35791 };
  assert.equal(updateSettings(db, atCap).ok, true);
  assert.deepEqual(getSettings(db), { ...DEFAULTS, ...atCap });
  assert.equal(effectiveLimits(DEFAULTS, { maxArmMinutes: 35792 }).maxArmMinutes, DEFAULTS.maxArmMinutes);
  assert.equal(effectiveLimits(DEFAULTS, { maxArmMinutes: 35791 }).maxArmMinutes, 35791);
});

test('limiter: a refusal never adds a key; live keys survive a sweep', () => {
  let t = 0;
  const l = createLimiter(() => t);
  assert.equal(l.hit('z', 0, 1000), false);
  assert.equal(l.size(), 0);
  assert.equal(l.hit('busy', 2, 100_000), true);
  t = 61_000;
  assert.equal(l.hit('busy', 2, 100_000), true); // sweep runs here, 'busy' stays live
  assert.equal(l.size(), 1);
  assert.equal(l.hit('busy', 2, 100_000), false); // both earlier hits still count
});

test('limiter count: the hits within the window, recording nothing', () => {
  let t = 0;
  const l = createLimiter(() => t);
  assert.equal(l.count('k', 1000), 0);
  assert.equal(l.size(), 0); // counting an unknown key adds nothing
  assert.equal(l.hit('k', 3, 1000), true);
  t = 600;
  assert.equal(l.hit('k', 3, 1000), true);
  assert.equal(l.hit('k', 3, 1000), true);
  assert.equal(l.hit('k', 3, 1000), false); // refused: not recorded
  assert.equal(l.count('k', 1000), 3);
  assert.equal(l.count('k', 1000), 3); // counting records nothing
  t = 999;
  assert.equal(l.count('k', 1000), 3);
  t = 1000;
  assert.equal(l.count('k', 1000), 2); // the hit at 0 slid out
  assert.equal(l.hit('k', 3, 1000), true); // and its budget is free again
});

test('limiter count: prunes only that key, with the key’s own window, and deletes it once empty', () => {
  let t = 0;
  const l = createLimiter(() => t);
  l.hit('a', 5, 1000);
  l.hit('b', 5, 1000);
  t = 1000;
  assert.equal(l.count('a', 1000), 0);
  assert.equal(l.size(), 1); // 'a' deleted; 'b' untouched
  // a longer window sees only what b's own 1 s window keeps (what a sweep would leave)
  assert.equal(l.count('b', 2000), 0);
  assert.equal(l.size(), 0);
});

test('limiter count: a shorter window drops no hit that hit() still counts, and keeps the key', () => {
  let t = 0;
  const l = createLimiter(() => t);
  assert.equal(l.hit('k', 2, 10_000), true);
  t = 5000;
  assert.equal(l.count('k', 1000), 0); // the hit at 0 is outside 1 s...
  assert.equal(l.size(), 1); // ...but inside k's own 10 s window: kept
  assert.equal(l.hit('k', 2, 10_000), true);
  assert.equal(l.count('k', 1000), 1);
  assert.equal(l.count('k', 10_000), 2); // both still kept
  assert.equal(l.hit('k', 2, 10_000), false); // and both still count: the limit holds
  t = 10_000;
  assert.equal(l.hit('k', 2, 10_000), true); // the hit at 0 has slid out of the 10 s window
});

test('limiter count: a longer window gives the same answer whether or not a sweep ran', () => {
  let t = 0;
  const quiet = createLimiter(() => t);
  const swept = createLimiter(() => t);
  for (const l of [quiet, swept]) l.hit('k', 5, 90_000);
  t = 50_000;
  for (const l of [quiet, swept]) l.hit('k', 5, 90_000); // under 60 s: no sweep yet
  t = 100_000; // k's hit at 0 is now past k's own 90 s window
  swept.hit('other', 5, 1000); // runs the sweep in one of them only
  assert.equal(quiet.count('k', 200_000), 1);
  assert.equal(swept.count('k', 200_000), 1);
});

test('updateSettings refuses non-object patches and writes nothing', () => {
  const db = openDb();
  for (const bad of [null, [], [{ pollMs: 2000 }], 5]) {
    assert.equal(updateSettings(db, bad).ok, false);
  }
  assert.deepEqual(getSettings(db), DEFAULTS);
});

test('getSettings ignores unknown and invalid stored rows', () => {
  const db = openDb();
  writeSettings(db, { bogus: 1, pollMs: 5, maxWatches: 3 });
  const s = getSettings(db);
  assert.equal('bogus' in s, false);
  assert.equal(s.pollMs, DEFAULTS.pollMs);
  assert.equal(s.maxWatches, 3);
});
