# Task 8 — controller rulings (binding where the brief is silent)

These are requirements decided by the controller. The brief stays the primary source; these rulings settle the points it leaves open.

## password.js
- `hashPassword(pw)`:
  - A non-string or empty `pw` throws a TypeError.
  - The salt is 16 random bytes.
  - It calls `scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 })`.
  - The result string is exactly `scrypt$16384$8$1$<salt b64u>$<hash b64u>`.
- `verifyPassword(pw, stored)` never throws:
  - It returns false for a non-string `pw` or `stored`.
  - It returns false for any `stored` that is not exactly `scrypt$16384$8$1$<b64u>$<b64u>`. Only these parameters are accepted, so a stored string can never request a huge scrypt cost.
  - It returns false when the decoded hash is not 64 bytes.
  - Otherwise it compares with `crypto.timingSafeEqual`.

## totp.js
- Base32 follows RFC 4648: alphabet `A–Z2–7`, no padding on output. Decoding is case-insensitive and ignores spaces and `=`. Any other character fails.
  - `totp` throws a TypeError on an invalid secret.
  - `verifyTotp` returns false on an invalid secret.
- `newTotpSecret()` turns 20 random bytes into 32 base32 characters.
- `totp(secretB32, timeMs, digits = 6)`:
  - The counter is `Math.floor(timeMs / 30000)`, written as 8 bytes big-endian.
  - It takes an HMAC-SHA1 and applies RFC 4226 dynamic truncation.
  - The result is `% 10 ** digits`, left-padded with zeros.
- `verifyTotp(secretB32, code, timeMs)` never throws:
  - `code` must be a string of exactly 6 digits after trimming spaces. Anything else returns false.
  - It accepts the steps −1, 0 and +1, and compares in constant time (equal-length buffers with `timingSafeEqual`).
  - Replay protection is not part of this task.
- `otpauthUri(secret, username)` returns `otpauth://totp/PeriPrint:${encodeURIComponent(username)}?secret=${secret}&issuer=PeriPrint`.

## cli.js
- Usage is `node server/cli.js create-admin <username>`.
  - An unknown or missing command, or a missing username, prints the usage to stderr and exits 1.
  - The username must match `/^[A-Za-z0-9._@-]{1,64}$/`. Otherwise it prints a message to stderr and exits 1.
- `ADMIN_PASSWORD` must be at least 12 characters. If it is missing or shorter, the CLI prints `ADMIN_PASSWORD must be at least 12 characters` to stderr and exits 1. It never echoes the password.
- `DATA_DIR`:
  - It defaults to `./data`, resolved against the current working directory. This is the same default Task 10's index.js uses.
  - The CLI creates the directory if it is missing (`mkdirSync(..., { recursive: true })`).
  - The database is `<DATA_DIR>/periprint.db`, opened with `openDb`.
- The CLI calls `createAdmin(db, { username, passwordHash: hashPassword(pw), totpSecret: newTotpSecret(), now: Date.now() })`.
  - If that returns false, it prints `An admin already exists.` to stderr and exits 1.
  - On success it prints `Admin <username> created. Add this to your authenticator app (shown once):` to stdout, then the otpauth URI on its own line, and exits 0.
  - It closes the DB before exiting.
- Keep the CLI as a small dispatcher, so Task 10/DEPLOY.md can document it. Don't add other commands.

## Tests (tests/server-admin-auth.test.mjs)
- Cover every brief case. Also cover:
  - `verifyTotp` rejects non-6-digit input without throwing.
  - `verifyPassword` returns false for malformed stored strings, including other scrypt parameters.
  - `otpauthUri` encodes a username with `@`.
  - CLI behaviour, run with `spawnSync(process.execPath, ['server/cli.js', 'create-admin', 'me'], { env: { ...process.env, DATA_DIR: <fresh temp dir>, ADMIN_PASSWORD } })`:
    - The first run exits 0 and prints the URI.
    - The second run exits 1 with the refusal.
    - A short password exits 1.
    - Remove the temp dir afterwards.
  - Keep the test output clean. The child process's stderr (including its node:sqlite warning) is captured, not printed.

## Additions after cycle 2 review (2026-12-25)
- R63: "after trimming spaces" in `verifyTotp` means `String.prototype.trim()` (surrounding whitespace, including a pasted trailing newline). Internal spaces still fail the 6-digit check.
- Base32 decoding also rejects, with the same TypeError, a stripped length ≡ 1, 3 or 6 (mod 8). RFC 4648 never produces those lengths, and 'A' would decode to an empty HMAC key.
