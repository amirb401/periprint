import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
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

test('cli refuses a short password, bad username and bad usage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pp-cli-'));
  try {
    const short = runCli(dir, 'x'.repeat(11));
    assert.equal(short.status, 1);
    assert.match(short.stderr, /ADMIN_PASSWORD must be at least 12 characters/);
    assert.ok(!short.stderr.includes('x'.repeat(11)));
    assert.equal(runCli(dir, 'a-long-enough-pw-1', ['create-admin', 'bad name!']).status, 1);
    const noUser = runCli(dir, 'a-long-enough-pw-1', ['create-admin']);
    assert.equal(noUser.status, 1);
    assert.match(noUser.stderr, /[Uu]sage/);
    assert.equal(runCli(dir, 'a-long-enough-pw-1', ['nope']).status, 1);
    assert.equal(runCli(dir, 'a-long-enough-pw-1', []).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
