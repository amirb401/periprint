// Admin password hashing: scrypt with fixed parameters, stored as
// scrypt$N$r$p$<salt b64u>$<hash b64u>.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const N = 16384, R = 8, P = 1, KEYLEN = 64;
const B64U = /^[A-Za-z0-9_-]+$/;

export function hashPassword(pw) {
  if (typeof pw !== 'string' || pw.length === 0) throw new TypeError('password must be a non-empty string');
  const salt = randomBytes(16);
  const hash = scryptSync(pw, salt, KEYLEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export function verifyPassword(pw, stored) {
  try {
    if (typeof pw !== 'string' || typeof stored !== 'string') return false;
    const parts = stored.split('$');
    if (parts.length !== 6) return false;
    const [tag, n, r, p, saltB64, hashB64] = parts;
    // Only our own parameters are accepted, so a stored string can't request a huge scrypt cost.
    if (tag !== 'scrypt' || n !== String(N) || r !== String(R) || p !== String(P)) return false;
    if (!B64U.test(saltB64) || !B64U.test(hashB64)) return false;
    const salt = Buffer.from(saltB64, 'base64url');
    const expected = Buffer.from(hashB64, 'base64url');
    if (salt.length === 0 || expected.length !== KEYLEN) return false;
    const actual = scryptSync(pw, salt, KEYLEN, { N, r: R, p: P });
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
