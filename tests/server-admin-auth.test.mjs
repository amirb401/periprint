import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword, verifyPassword } from '../server/admin/password.js';
import { newTotpSecret, totp, verifyTotp, otpauthUri } from '../server/admin/totp.js';

const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const CLI = fileURLToPath(new URL('../server/cli.js', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('totp matches the RFC 6238 vectors', () => {
  assert.equal(totp(RFC_SECRET, 59_000, 8), '94287082');
  assert.equal(totp(RFC_SECRET, 1111111109_000, 8), '07081804');
  assert.equal(totp(RFC_SECRET.toLowerCase(), 59_000, 8), '94287082');
  assert.equal(totp(RFC_SECRET, 59_000).length, 6);
});

test('totp throws on an invalid secret', () => {
  assert.throws(() => totp('not*base32!', 0), TypeError);
});

test('verifyTotp accepts +-1 step and rejects 2 steps away', () => {
  const t = 1_700_000_000_000;
  const code = totp(RFC_SECRET, t);
  assert.equal(verifyTotp(RFC_SECRET, code, t), true);
  assert.equal(verifyTotp(RFC_SECRET, code, t + 30_000), true);
  assert.equal(verifyTotp(RFC_SECRET, code, t - 30_000), true);
  assert.equal(verifyTotp(RFC_SECRET, code, t + 60_000), false);
  assert.equal(verifyTotp(RFC_SECRET, code, t - 60_000), false);
  assert.equal(verifyTotp(RFC_SECRET, ` ${code} `, t), true);
});

test('verifyTotp rejects malformed input without throwing', () => {
  const t = 59_000;
  for (const bad of ['', '12345', '1234567', 'abcdef', '12 3456', null, undefined, 123456, {}]) {
    assert.equal(verifyTotp(RFC_SECRET, bad, t), false);
  }
  assert.equal(verifyTotp('bad*secret', '123456', t), false);
  assert.equal(verifyTotp(null, '123456', t), false);
});

test('newTotpSecret is 32 base32 chars and random', () => {
  const a = newTotpSecret();
  assert.match(a, /^[A-Z2-7]{32}$/);
  assert.notEqual(a, newTotpSecret());
  assert.equal(verifyTotp(a, totp(a, 5_000_000), 5_000_000), true);
});

test('otpauthUri has the exact shape and encodes the username', () => {
  assert.equal(otpauthUri('ABC', 'me'), 'otpauth://totp/PeriPrint:me?secret=ABC&issuer=PeriPrint');
  assert.equal(otpauthUri('ABC', 'me@x.io'), 'otpauth://totp/PeriPrint:me%40x.io?secret=ABC&issuer=PeriPrint');
});

test('password hash round-trips, rejects wrong, and is salted', () => {
  const h = hashPassword('correct horse battery');
  assert.match(h, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert.equal(verifyPassword('correct horse battery', h), true);
  assert.equal(verifyPassword('correct horse batterz', h), false);
  assert.notEqual(h, hashPassword('correct horse battery'));
});

test('hashPassword rejects non-string and empty', () => {
  assert.throws(() => hashPassword(''), TypeError);
  assert.throws(() => hashPassword(null), TypeError);
  assert.throws(() => hashPassword(12345), TypeError);
});

test('verifyPassword returns false for malformed stored strings, never throws', () => {
  const h = hashPassword('pw-for-malformed-test');
  const [, , , , salt, hash] = h.split('$');
  const bad = [
    '', 'garbage', null, undefined, 5,
    `scrypt$32768$8$1$${salt}$${hash}`,
    `scrypt$16384$16$1$${salt}$${hash}`,
    `scrypt$16384$8$2$${salt}$${hash}`,
    `scrypt$16384$8$1$${salt}`,
    `scrypt$16384$8$1$${salt}$${hash}$extra`,
    `bcrypt$16384$8$1$${salt}$${hash}`,
    `scrypt$16384$8$1$${salt}$${hash.slice(0, 20)}`,
    `scrypt$16384$8$1$${salt}$`,
    `scrypt$16384$8$1$$${hash}`,
    `scrypt$16384$8$1$${salt}$!!!`,
  ];
  for (const s of bad) assert.equal(verifyPassword('pw-for-malformed-test', s), false);
  assert.equal(verifyPassword(null, h), false);
  assert.equal(verifyPassword(123, h), false);
  assert.equal(verifyPassword('pw-for-malformed-test', h), true);
});

function runCli(dataDir, password, args = ['create-admin', 'me']) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8',
    env: { ...process.env, DATA_DIR: dataDir, ADMIN_PASSWORD: password },
  });
}

test('cli create-admin creates once, then refuses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pp-cli-'));
  try {
    const pw = 'a-long-enough-pw-1';
    const r1 = runCli(dir, pw);
    assert.equal(r1.status, 0, r1.stderr);
    assert.match(r1.stdout, /Admin me created\. Add this to your authenticator app \(shown once\):/);
    assert.match(r1.stdout, /^otpauth:\/\/totp\/PeriPrint:me\?secret=[A-Z2-7]{32}&issuer=PeriPrint$/m);
    assert.ok(!r1.stdout.includes(pw) && !r1.stderr.includes(pw));
    const r2 = runCli(dir, pw);
    assert.equal(r2.status, 1);
    assert.match(r2.stderr, /An admin already exists\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('totp rejects non-ASCII characters that uppercase into the alphabet', () => {
  assert.throws(() => totp('\u0131\u0131\u0131\u0131', 0), TypeError);
  assert.throws(() => totp('\u00df\u00df\u00df\u00df', 0), TypeError);
  assert.equal(verifyTotp('\u0131\u0131\u0131\u0131', '123456', 0), false);
});

test('verifyTotp still checks steps 0 and +1 when step -1 is before the epoch', () => {
  const s = RFC_SECRET;
  assert.equal(verifyTotp(s, totp(s, 10_000), 10_000), true);
  assert.equal(verifyTotp(s, totp(s, 40_000), 10_000), true);
});

const USAGE_RE = /Usage: node server\/cli\.js create-admin <username>/;
const GOOD_PW = 'a-long-enough-pw-1';

test('cli failures exit 1 with the right message and never create the database', () => {
  const cases = [
    { name: 'short password', pw: 'x'.repeat(11), args: ['create-admin', 'me'], re: /ADMIN_PASSWORD must be at least 12 characters/ },
    { name: 'bad username', pw: GOOD_PW, args: ['create-admin', 'bad name!'], re: /Username must be/ },
    { name: 'missing username', pw: GOOD_PW, args: ['create-admin'], re: USAGE_RE },
    { name: 'unknown command', pw: GOOD_PW, args: ['nope'], re: USAGE_RE },
    { name: 'no args', pw: GOOD_PW, args: [], re: USAGE_RE },
  ];
  for (const c of cases) {
    const dir = mkdtempSync(join(tmpdir(), 'pp-cli-'));
    try {
      const r = runCli(dir, c.pw, c.args);
      assert.equal(r.status, 1, c.name);
      assert.match(r.stderr, c.re, c.name);
      assert.ok(!r.stderr.includes(c.pw) && !r.stdout.includes(c.pw), c.name + ' echoed password');
      assert.equal(existsSync(join(dir, 'periprint.db')), false, c.name + ' created db');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
