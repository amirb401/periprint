// Admin sign-in with Google: OpenID Connect authorization code flow with PKCE, limited to one
// address (ADMIN_EMAIL). start() builds the Google URL and keeps its state and PKCE verifier in
// memory for 10 minutes; finish() checks the state, trades the code for an ID token, checks the
// token's claims and compares its email with the admin's. finish() never throws, and nothing here
// logs or returns the client secret, the code, the verifier or a token.
import { createHash, randomBytes } from 'node:crypto';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_ISSUERS = Object.freeze(['https://accounts.google.com', 'accounts.google.com']);

const PENDING_MS = 600_000;
const MAX_PENDING = 1000;
const MAX_CODE = 2048;
const EXP_LEEWAY_MS = 60_000;
const MAX_TIMER_MS = 2 ** 31 - 1; // Node's timer ceiling, as in server/settings.js
const B64U = /^[A-Za-z0-9_-]+$/;

const fail = (reason) => ({ ok: false, reason });
const nonEmpty = (v) => typeof v === 'string' && v !== '';
const trimmed = (v) => (typeof v === 'string' ? v.trim() : '');
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const random32 = () => randomBytes(32).toString('base64url');
const s256 = (verifier) => createHash('sha256').update(verifier).digest('base64url');
// Folds the case of ASCII letters only. String toLowerCase() applies Unicode case mapping, which
// turns lookalikes such as U+212A KELVIN SIGN into ASCII 'k'.
const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

// The claims of a header.payload.signature token, or null when the payload isn't a base64url JSON
// object. The alphabet is checked first because Node's decoder silently skips junk characters.
function readClaims(idToken) {
  const parts = idToken.split('.');
  if (parts.length !== 3 || !B64U.test(parts[1])) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return isPlainObject(claims) ? claims : null;
  } catch {
    return null;
  }
}

export function createGoogleAuth({
  clientId: rawClientId, clientSecret: rawClientSecret, redirectUri: rawRedirectUri, adminEmail: rawAdminEmail,
  fetchFn = fetch, now = Date.now, timeoutMs = 10_000,
}) {
  // AbortSignal.timeout() throws on a bad value, and caps one above MAX_TIMER_MS at 1 ms; inside
  // finish() either would pass for google_unreachable.
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS) {
    throw new TypeError(`timeoutMs must be an integer from 1 to ${MAX_TIMER_MS}`);
  }
  // Trimmed once, here, and only the trimmed copies are used below: a stray space or newline in an
  // env value would otherwise count as configured but never sign in.
  const clientId = trimmed(rawClientId);
  const clientSecret = trimmed(rawClientSecret);
  const redirectUri = trimmed(rawRedirectUri);
  const adminEmail = trimmed(rawAdminEmail);
  const configured = [clientId, clientSecret, redirectUri, adminEmail].every((v) => v !== '');
  const pending = new Map(); // state → { verifier, expiresAt }, oldest first

  function start() {
    if (!configured) throw new Error('google sign-in is not configured');
    const t = now();
    for (const [key, entry] of pending) if (entry.expiresAt <= t) pending.delete(key);
    if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
    const state = random32();
    const verifier = random32();
    pending.set(state, { verifier, expiresAt: t + PENDING_MS });
    // No login_hint: start() is unauthenticated and must not reveal the admin's address.
    const query = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email',
      state,
      code_challenge: s256(verifier),
      code_challenge_method: 'S256',
    });
    return { state, url: `${GOOGLE_AUTH_URL}?${query}` };
  }

  async function finish(input) {
    try {
      if (!configured) return fail('not_configured');
      const { code, state, cookieState } = input ?? {};
      // Consumed before any check, so a state works at most once whatever happens next.
      const entry = typeof state === 'string' ? pending.get(state) : undefined;
      if (entry) pending.delete(state);
      if (!nonEmpty(code) || !nonEmpty(state) || !nonEmpty(cookieState) || code.length > MAX_CODE
        || state !== cookieState || !entry || entry.expiresAt <= now()) return fail('bad_state');

      let text;
      try {
        const res = await fetchFn(GOOGLE_TOKEN_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({
            code,
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uri: redirectUri,
            grant_type: 'authorization_code',
            code_verifier: entry.verifier,
          }).toString(),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          // Google's error body is never read or echoed, only cancelled (best-effort, never awaited)
          // so undici frees the connection now rather than at GC.
          try { Promise.resolve(res.body?.cancel()).catch(() => {}); } catch { /* ignore */ }
          return fail('google_refused');
        }
        text = await res.text();
      } catch {
        return fail('google_unreachable'); // network error, timeout or redirect, before or during the body
      }
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        return fail('google_bad_response');
      }
      if (!isPlainObject(body) || !nonEmpty(body.id_token)) return fail('google_bad_response');
      const claims = readClaims(body.id_token);
      if (!claims) return fail('google_bad_response');

      // The ID token came straight from Google's token endpoint over TLS, so its signature is not
      // verified (OpenID Connect Core 3.1.3.7); its claims are.
      const { iss, aud, exp, email, email_verified: verified } = claims;
      if (!GOOGLE_ISSUERS.includes(iss) || typeof aud !== 'string' || aud !== clientId
        || !Number.isFinite(exp) || exp * 1000 + EXP_LEEWAY_MS <= now()
        || (verified !== true && verified !== 'true') || !nonEmpty(email)) return fail('bad_token');

      // The token's email exactly as received (no trimming) against the trimmed ADMIN_EMAIL.
      if (asciiLower(email) !== asciiLower(adminEmail)) return { ok: false, reason: 'not_admin', email };
      return { ok: true, email };
    } catch {
      return fail('server_error');
    }
  }

  return { configured, start, finish };
}
