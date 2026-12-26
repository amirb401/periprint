### Task 4: Activation and device-signature auth

**Files:**
- Create: `server/auth.js`
- Test: `tests/server-auth.test.mjs`

**Interfaces:**
- Consumes: repo users/codes/devices/events (Task 2).
- Produces:
  - `AUTH_PREFIX = 'periprint-auth:'`, `newNonce() → string` (32 random bytes, base64url).
  - `verifySignature(publicKeySpkiB64u, nonce, sigB64u) → boolean` (`crypto.verify('sha256', …, { key, format: 'der', type: 'spki', dsaEncoding: 'ieee-p1363' }, …)`; false on any parse error).
  - `activate(db, { code, publicKey, name, email, platform, nonce, sig, ip, now }) → { ok: true, userId, deviceId } | { ok: false, reason: 'bad_code'|'code_used'|'code_revoked'|'bad_signature'|'bad_input'|'goo_user_revoked' }`. It checks the signature first (proves the phone holds the key), then the code. On `code_used` it logs `code_reuse` on the code's user. On success it creates the user if the code has none (name/email required, trimmed, ≤ 100/200 chars), otherwise updates the name/email if given. It refuses if that user is `revoked`, then `addDevice`, `useCode` and logs `activated`. Everything runs in one transaction.
  - `authenticate(db, { deviceId, nonce, sig, now, ip }) → { ok: true, user, device } | { ok: false, reason: 'unknown_device'|'device_revoked'|'bad_signature'|'suspended'|'revoked', detail? }` (`detail` = `status_reason` for suspended/revoked). Logs `auth_fail` with the reason on failure.

- [ ] **Step 1: Write failing tests** using real keys from `globalThis.crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign','verify'])`. Export the public key as `spki`, sign `AUTH_PREFIX + nonce`, base64url both. Cases: activate ok → user + device exist, code used; same code again with a new key → `code_used` and a `code_reuse` event on that user; signature over a different nonce → `bad_signature`; authenticate ok; after a second activation for the same user (a new code with `userId`), the first device → `device_revoked`; suspended user → `suspended` with detail; random deviceId → `unknown_device`.
- [ ] **Step 2: Run** `node --test tests/server-auth.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(server): activation codes and device-key auth"`

---

