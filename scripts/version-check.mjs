#!/usr/bin/env node
// Release guard: every deploy must carry a NEW version with a changelog entry.
//
//   node scripts/version-check.mjs                    local consistency only
//   node scripts/version-check.mjs --against <url>    + must differ from the version live at <url>
//   node scripts/version-check.mjs --against-sha <sha> + must differ from sw.js at that git commit
//
// Local consistency = sw.js VERSION === src/ui/platform.js APP_VERSION, and
// CHANGELOG.md has a "## vNN" section for it.
// Used by `npm run deploy` / `deploy:dev` and by .githooks/pre-push (main).
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');

export const swVersion = (src) => /const VERSION = '(v\d+)'/.exec(src)?.[1] || null;
export const appVersion = (src) => /export const APP_VERSION = '(v\d+)'/.exec(src)?.[1] || null;
export const changelogHas = (md, v) => new RegExp(`^## ${v}\\b`, 'm').test(md);

export function localProblems() {
  const sw = swVersion(read('sw.js'));
  const app = appVersion(read('src/ui/platform.js'));
  const out = [];
  if (!sw) out.push('sw.js: VERSION not found');
  if (!app) out.push('src/ui/platform.js: APP_VERSION not found');
  if (sw && app && sw !== app) out.push(`version mismatch: sw.js ${sw}, platform.js ${app} (bump both)`);
  if (sw && !changelogHas(read('CHANGELOG.md'), sw)) out.push(`CHANGELOG.md has no "## ${sw}" section`);
  return { version: sw, problems: out };
}

async function main(argv) {
  const { version, problems } = localProblems();
  let live = null;
  const i = argv.indexOf('--against');
  const j = argv.indexOf('--against-sha');
  if (i >= 0) {
    const url = argv[i + 1].replace(/\/$/, '');
    try {
      const r = await fetch(`${url}/sw.js?v=${Date.now()}`, { cache: 'no-store' });
      live = r.ok ? swVersion(await r.text()) : null;
    } catch (e) {
      console.warn(`version-check: couldn't read the live version at ${url} (${e.message}); checking locally only`);
    }
  } else if (j >= 0) {
    try { live = swVersion(execFileSync('git', ['show', `${argv[j + 1]}:sw.js`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); } catch { live = null; }
  }
  if (live && version && live === version) problems.push(`${version} is already deployed there: bump the version (sw.js + src/ui/platform.js) and add a CHANGELOG.md entry`);
  if (problems.length) {
    console.error(`\n✖ Release blocked:\n  - ${problems.join('\n  - ')}\n`);
    process.exit(1);
  }
  console.log(`✔ version ${version}${live ? ` (live: ${live})` : ''}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
