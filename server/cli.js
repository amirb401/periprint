// Admin CLI. Usage: node server/cli.js create-admin <username>
// Reads ADMIN_PASSWORD (>= 12 chars) and DATA_DIR (default ./data) from the environment.
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openDb } from './db.js';
import { createAdmin } from './repo/admin.js';
import { hashPassword } from './admin/password.js';
import { newTotpSecret, otpauthUri } from './admin/totp.js';

const USAGE = 'Usage: node server/cli.js create-admin <username>';

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

function createAdminCommand(username) {
  if (!username) fail(USAGE);
  if (!/^[A-Za-z0-9._@-]{1,64}$/.test(username)) fail('Username must be 1-64 characters of letters, digits and . _ @ -');
  const pw = process.env.ADMIN_PASSWORD;
  if (typeof pw !== 'string' || pw.length < 12) fail('ADMIN_PASSWORD must be at least 12 characters');
  const dataDir = resolve(process.env.DATA_DIR || './data');
  mkdirSync(dataDir, { recursive: true });
  const db = openDb(join(dataDir, 'periprint.db'));
  let created;
  const totpSecret = newTotpSecret();
  try {
    created = createAdmin(db, { username, passwordHash: hashPassword(pw), totpSecret, now: Date.now() });
  } finally {
    db.close();
  }
  if (!created) fail('An admin already exists.');
  console.log(`Admin ${username} created. Add this to your authenticator app (shown once):`);
  console.log(otpauthUri(totpSecret, username));
}

const [command, username] = process.argv.slice(2);
if (command === 'create-admin') createAdminCommand(username);
else fail(USAGE);
