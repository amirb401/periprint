// TOTP (RFC 6238, SHA-1, 30 s step) with RFC 4648 base32 secrets.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_MS = 30_000;

function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(s) {
  if (typeof s !== 'string') throw new TypeError('invalid base32 secret');
  const stripped = s.replace(/[ =]/g, '');
  if (!/^[A-Za-z2-7]+$/.test(stripped)) throw new TypeError('invalid base32 secret');
  // RFC 4648 never yields a length of 1, 3 or 6 (mod 8).
  if ([1, 3, 6].includes(stripped.length % 8)) throw new TypeError('invalid base32 secret');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of stripped.toUpperCase()) {
    const idx = ALPHABET.indexOf(ch);
    value = ((value << 5) | idx) & 0xffffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export const newTotpSecret = () => base32Encode(randomBytes(20));

export function totp(secretB32, timeMs, digits = 6) {
  const key = base32Decode(secretB32);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timeMs / STEP_MS)));
  const mac = createHmac('sha1', key).update(counter).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export function verifyTotp(secretB32, code, timeMs) {
  try {
    if (typeof code !== 'string') return false;
    const c = code.trim();
    if (!/^\d{6}$/.test(c)) return false;
    const given = Buffer.from(c);
    let ok = false;
    for (const step of [-1, 0, 1]) {
      if (timeMs + step * STEP_MS < 0) continue; // before the epoch: cannot match
      const want = Buffer.from(totp(secretB32, timeMs + step * STEP_MS));
      if (timingSafeEqual(given, want)) ok = true;
    }
    return ok;
  } catch {
    return false;
  }
}

export const otpauthUri = (secret, username) =>
  `otpauth://totp/PeriPrint:${encodeURIComponent(username)}?secret=${secret}&issuer=PeriPrint`;
