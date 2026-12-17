import test from 'node:test';
import assert from 'node:assert/strict';
import { localProblems, swVersion, appVersion, changelogHas } from '../scripts/version-check.mjs';

test('release: sw.js and platform.js agree, and CHANGELOG.md covers the version', () => {
  const { version, problems } = localProblems();
  assert.match(version, /^v\d+$/);
  assert.deepEqual(problems, []);
});

test('version parsers', () => {
  assert.equal(swVersion("const VERSION = 'v31';"), 'v31');
  assert.equal(appVersion("export const APP_VERSION = 'v31';"), 'v31');
  assert.equal(changelogHas('# x\n\n## v31 · 2026-12-17\n- a', 'v31'), true);
  assert.equal(changelogHas('## v310 · x', 'v31'), false);
});
