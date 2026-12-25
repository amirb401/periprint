import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createGoogleAuth, GOOGLE_AUTH_URL, GOOGLE_TOKEN_URL, GOOGLE_ISSUERS,
} from '../server/admin/google.js';

const CLIENT_ID = 'client-123.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-test-client-secret';
const REDIRECT_URI = 'https://pp.example/admin/api/oauth/callback';
const ADMIN_EMAIL = 'Owner@Example.com';
const CODE = '4/0Ab-test-authorization-code';
const ACCESS_TOKEN = 'ya29.test-access-token';
const T0 = 1_900_000_000_000; // the fake clock, on a whole second
const NOW_S = T0 / 1000;
const B64U_32 = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url without padding
const OK = { ok: true, email: 'owner@example.com' };
const BAD_STATE = { ok: false, reason: 'bad_state' };

const b64u = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
const s256 = (verifier) => createHash('sha256').update(verifier).digest('base64url');
const challengeOf = (url) => new URL(url).searchParams.get('code_challenge');
const verifierSent = (call) => new URLSearchParams(call.init.body).get('code_verifier');

// An unsigned stand-in for Google's ID token: header.payload.signature (a string payload is raw JSON).
const idToken = (payload) => [b64u({ alg: 'RS256', kid: 'k1', typ: 'JWT' }), b64u(payload), 'c2lnbmF0dXJl'].join('.');
const claims = (over = {}) => ({
  iss: 'https://accounts.google.com', azp: CLIENT_ID, aud: CLIENT_ID, sub: '1234567890',
  email: 'owner@example.com', email_verified: true, iat: NOW_S - 10, exp: NOW_S + 3590, ...over,
});
const tokenReply = (over) => ({
  body: { access_token: ACCESS_TOKEN, expires_in: 3599, token_type: 'Bearer', scope: 'openid email', id_token: idToken(claims(over)) },
});

// Fake token endpoint. reply is an Error (the fetch rejects with it) or { status = 200, ... } with
// body (a JSON value, served as its JSON text), raw (text served as-is, e.g. not JSON) or readError
// (reading the body rejects with it: the connection failed after the headers). stream is what
// res.body is; by default a stub that counts cancel() calls.
function fakeGoogle(reply) {
  const calls = [];
  const reads = { text: 0, json: 0, cancel: 0 };
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    if (reply instanceof Error) throw reply;
    const status = reply.status ?? 200;
    const read = async () => {
      if (reply.readError) throw reply.readError;
      return 'raw' in reply ? reply.raw : JSON.stringify(reply.body);
    };
    return {
      ok: status >= 200 && status < 300,
      status,
      body: 'stream' in reply ? reply.stream : { cancel: async () => { reads.cancel++; } },
      text: async () => { reads.text++; return read(); },
      json: async () => { reads.json++; return JSON.parse(await read()); },
    };
  };
  return { calls, fetchFn, reads };
}

function setup({ reply = tokenReply(), ...options } = {}) {
  let t = T0;
  const google = fakeGoogle(reply);
  const auth = createGoogleAuth({
    clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUri: REDIRECT_URI, adminEmail: ADMIN_EMAIL,
    fetchFn: google.fetchFn, now: () => t, ...options,
  });
  return { auth, google, calls: google.calls, setTime: (ms) => { t = ms; } };
}

// start(), then finish() with the matching cookie, as the browser would.
async function signIn(reply, options = {}) {
  const s = setup({ reply, ...options });
  const started = s.auth.start();
  const result = await s.auth.finish({ code: CODE, state: started.state, cookieState: started.state });
  return { ...s, started, result };
}

test('exports Google’s endpoints and issuers', () => {
  assert.equal(GOOGLE_AUTH_URL, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(GOOGLE_TOKEN_URL, 'https://oauth2.googleapis.com/token');
  assert.deepEqual(GOOGLE_ISSUERS, ['https://accounts.google.com', 'accounts.google.com']);
});

test('start() returns a fresh state and the Google URL with exactly the PKCE parameters', () => {
  const { auth, calls } = setup();
  const a = auth.start();
  assert.deepEqual(Object.keys(a), ['state', 'url']);
  assert.match(a.state, B64U_32);
  assert.ok(a.url.startsWith(`${GOOGLE_AUTH_URL}?`));
  const params = new URL(a.url).searchParams;
  assert.deepEqual([...params.keys()],
    ['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'code_challenge', 'code_challenge_method']);
  assert.equal(params.get('client_id'), CLIENT_ID);
  assert.equal(params.get('redirect_uri'), REDIRECT_URI);
  assert.equal(params.get('response_type'), 'code');
  assert.equal(params.get('scope'), 'openid email');
  assert.equal(params.get('state'), a.state);
  assert.match(params.get('code_challenge'), B64U_32); // a SHA-256 digest
  assert.equal(params.get('code_challenge_method'), 'S256');
  // start() is unauthenticated: the URL reveals neither the admin's address nor the secret.
  assert.ok(!decodeURIComponent(a.url).toLowerCase().includes(ADMIN_EMAIL.toLowerCase()));
  assert.ok(!a.url.includes(CLIENT_SECRET));
  const b = auth.start();
  assert.notEqual(b.state, a.state);
  assert.notEqual(challengeOf(b.url), challengeOf(a.url));
  assert.equal(calls.length, 0);
});

test('finish() posts the code, the secret, the redirect URI and the verifier behind its start() challenge', async () => {
  const { calls, started, result } = await signIn();
  assert.deepEqual(result, OK);
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, GOOGLE_TOKEN_URL);
  assert.deepEqual(Object.keys(init).sort(), ['body', 'headers', 'method', 'redirect', 'signal']);
  assert.equal(init.method, 'POST');
  assert.deepEqual(init.headers, { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' });
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(typeof init.body, 'string');
  const form = new URLSearchParams(init.body);
  assert.deepEqual([...form.keys()], ['code', 'client_id', 'client_secret', 'redirect_uri', 'grant_type', 'code_verifier']);
  assert.equal(form.get('code'), CODE);
  assert.equal(form.get('client_id'), CLIENT_ID);
  assert.equal(form.get('client_secret'), CLIENT_SECRET);
  assert.equal(form.get('redirect_uri'), REDIRECT_URI);
  assert.equal(form.get('grant_type'), 'authorization_code');
  const verifier = form.get('code_verifier');
  assert.match(verifier, B64U_32);
  assert.equal(s256(verifier), challengeOf(started.url));
  assert.ok(!started.url.includes(verifier)); // the verifier leaves only in the token request
});

test('each state keeps its own verifier (two sign-ins in flight)', async () => {
  const { auth, calls } = setup();
  const a = auth.start();
  const b = auth.start();
  assert.deepEqual(await auth.finish({ code: CODE, state: b.state, cookieState: b.state }), OK);
  assert.deepEqual(await auth.finish({ code: CODE, state: a.state, cookieState: a.state }), OK);
  assert.equal(s256(verifierSent(calls[0])), challengeOf(b.url));
  assert.equal(s256(verifierSent(calls[1])), challengeOf(a.url));
});

test('a cookie that does not match the state gives bad_state without calling Google, and consumes the state', async () => {
  const { auth, calls } = setup();
  const a = auth.start();
  const b = auth.start();
  assert.deepEqual(await auth.finish({ code: CODE, state: a.state, cookieState: b.state }), BAD_STATE);
  assert.deepEqual(await auth.finish({ code: CODE, state: a.state, cookieState: a.state }), BAD_STATE);
  assert.equal(calls.length, 0);
  // Only the URL's state is consumed; the cookie's state is still pending.
  assert.deepEqual(await auth.finish({ code: CODE, state: b.state, cookieState: b.state }), OK);
});

test('an unknown state gives bad_state without calling Google', async () => {
  const { auth, calls } = setup();
  auth.start();
  const forged = Buffer.alloc(32, 7).toString('base64url');
  assert.deepEqual(await auth.finish({ code: CODE, state: forged, cookieState: forged }), BAD_STATE);
  assert.equal(calls.length, 0);
});

test('a state expires 10 minutes after start()', async () => {
  const { auth, calls, setTime } = setup();
  const fresh = auth.start();
  const stale = auth.start();
  setTime(T0 + 599_999);
  assert.deepEqual(await auth.finish({ code: CODE, state: fresh.state, cookieState: fresh.state }), OK);
  setTime(T0 + 600_000);
  assert.deepEqual(await auth.finish({ code: CODE, state: stale.state, cookieState: stale.state }), BAD_STATE);
  assert.equal(calls.length, 1);
});

test('a state is single-use: after a successful finish the same state gives bad_state', async () => {
  const { auth, calls } = setup();
  const { state } = auth.start();
  assert.deepEqual(await auth.finish({ code: CODE, state, cookieState: state }), OK);
  assert.deepEqual(await auth.finish({ code: CODE, state, cookieState: state }), BAD_STATE);
  assert.equal(calls.length, 1);
});

test('missing or malformed inputs give bad_state without calling Google, and still consume the state', async () => {
  const { auth, calls } = setup();
  const malformed = [
    (s) => ({ code: '', state: s, cookieState: s }),
    (s) => ({ code: undefined, state: s, cookieState: s }),
    (s) => ({ code: 42, state: s, cookieState: s }),
    (s) => ({ code: CODE, state: s, cookieState: undefined }),
    (s) => ({ code: CODE, state: s, cookieState: '' }),
    (s) => ({ code: CODE, state: s, cookieState: [s] }),
  ];
  for (const make of malformed) {
    const { state } = auth.start();
    assert.deepEqual(await auth.finish(make(state)), BAD_STATE);
    assert.deepEqual(await auth.finish({ code: CODE, state, cookieState: state }), BAD_STATE);
  }
  const shapeless = [undefined, null, {}, { code: CODE }, { code: CODE, state: '', cookieState: '' }, { code: CODE, state: 5, cookieState: 5 }];
  for (const input of shapeless) assert.deepEqual(await auth.finish(input), BAD_STATE, JSON.stringify(input));
  assert.equal(calls.length, 0);
});

test('a code of 2,048 characters is accepted, one more is not', async () => {
  const { auth, calls } = setup();
  const a = auth.start();
  assert.deepEqual(await auth.finish({ code: 'c'.repeat(2049), state: a.state, cookieState: a.state }), BAD_STATE);
  assert.equal(calls.length, 0);
  const b = auth.start();
  assert.deepEqual(await auth.finish({ code: 'c'.repeat(2048), state: b.state, cookieState: b.state }), OK);
  assert.equal(new URLSearchParams(calls[0].init.body).get('code'), 'c'.repeat(2048));
});

test('a network error gives google_unreachable, and the state stays consumed', async () => {
  const { auth, calls, started, result } = await signIn(new Error('ECONNRESET'));
  assert.deepEqual(result, { ok: false, reason: 'google_unreachable' });
  assert.deepEqual(await auth.finish({ code: CODE, state: started.state, cookieState: started.state }), BAD_STATE);
  assert.equal(calls.length, 1);
});

test('a timeout (the fetch rejects with an AbortError) gives google_unreachable', async () => {
  const { result } = await signIn(new DOMException('This operation was aborted', 'AbortError'));
  assert.deepEqual(result, { ok: false, reason: 'google_unreachable' });
});

test('the token request is aborted after timeoutMs: google_unreachable', async () => {
  let signal;
  const fetchFn = (url, init) => new Promise((resolve, reject) => {
    signal = init.signal;
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  const { auth } = setup({ fetchFn, timeoutMs: 20 });
  const { state } = auth.start();
  const keepAlive = setTimeout(() => {}, 5000); // AbortSignal.timeout's timer is unref'd
  try {
    assert.deepEqual(await auth.finish({ code: CODE, state, cookieState: state }), { ok: false, reason: 'google_unreachable' });
  } finally { clearTimeout(keepAlive); }
  assert.equal(signal.reason.name, 'TimeoutError');
});

test('a non-2xx answer gives google_refused; Google’s error body is cancelled, never read', async () => {
  for (const status of [400, 401, 403, 500, 503]) {
    const { result, google } = await signIn({ status, body: { error: 'invalid_grant', error_description: 'Bad Request' } });
    assert.deepEqual(result, { ok: false, reason: 'google_refused' }, String(status));
    assert.deepEqual(google.reads, { text: 0, json: 0, cancel: 1 }, String(status));
  }
});

test('a body cancel that throws or rejects, or no body at all, still gives google_refused', async () => {
  const streams = {
    throws: { cancel() { throw new Error('cancel failed'); } },
    rejects: { cancel: async () => { throw new Error('cancel failed'); } },
    none: null,
  };
  for (const [label, stream] of Object.entries(streams)) {
    const { result, google } = await signIn({ status: 400, body: { error: 'invalid_grant' }, stream });
    assert.deepEqual(result, { ok: false, reason: 'google_refused' }, label);
    assert.equal(google.reads.text + google.reads.json, 0, label);
  }
});

test('a failure while reading the body is google_unreachable; malformed JSON is google_bad_response', async () => {
  for (const readError of [new TypeError('terminated'), new DOMException('This operation was aborted', 'AbortError')]) {
    const { result } = await signIn({ readError });
    assert.deepEqual(result, { ok: false, reason: 'google_unreachable' }, readError.name);
  }
  for (const raw of ['{"id_token":', '<html>oops</html>', '']) {
    const { result } = await signIn({ raw });
    assert.deepEqual(result, { ok: false, reason: 'google_bad_response' }, JSON.stringify(raw));
  }
});

test('non-JSON, a body that is not an object, or no usable id_token gives google_bad_response', async () => {
  const replies = [
    { raw: '<html>oops</html>' },
    { body: null }, { body: [] }, { body: 'id_token' }, { body: 5 },
    { body: {} }, { body: { access_token: ACCESS_TOKEN } },
    { body: { id_token: '' } }, { body: { id_token: 42 } }, { body: { id_token: null } },
    { body: { id_token: [idToken(claims())] } },
  ];
  for (const reply of replies) {
    const { result } = await signIn(reply);
    assert.deepEqual(result, { ok: false, reason: 'google_bad_response' }, JSON.stringify(reply));
  }
});

test('an id_token that is not three parts with a base64url JSON object payload gives google_bad_response', async () => {
  const header = b64u({ alg: 'RS256' });
  const good = idToken(claims());
  const payload = b64u(claims());
  const tokens = [
    'not-a-jwt',
    good.split('.').slice(0, 2).join('.'),
    `${good}.extra`,
    `${header}..sig`,
    `${header}.${b64u('not json')}.sig`,
    // Node's decoder would skip these junk characters and still find the claims.
    `${header}.${payload.slice(0, 8)}*${payload.slice(8)}.sig`,
    `${header}.${payload.slice(0, 8)} ${payload.slice(8)}.sig`,
    ...['null', '[1,2]', '"text"', '42', 'true'].map((json) => `${header}.${b64u(json)}.sig`),
  ];
  for (const token of tokens) {
    const { result } = await signIn({ body: { id_token: token } });
    assert.deepEqual(result, { ok: false, reason: 'google_bad_response' }, token);
  }
});

test('a wrong issuer or audience, an expired token or an unverified email gives bad_token, without the email', async () => {
  const cases = {
    iss: ['https://evil.example', 'https://accounts.google.com/', undefined, ['https://accounts.google.com']],
    aud: ['someone-else.apps.googleusercontent.com', CLIENT_ID.toUpperCase(), [CLIENT_ID], undefined],
    exp: [NOW_S - 60, NOW_S - 3600, String(NOW_S + 3600), undefined],
    email_verified: [false, 'false', 'TRUE', 1, undefined],
    email: ['', 42, undefined],
  };
  for (const [claim, values] of Object.entries(cases)) {
    for (const value of values) {
      const { result } = await signIn(tokenReply({ [claim]: value }));
      assert.deepEqual(result, { ok: false, reason: 'bad_token' }, `${claim}=${JSON.stringify(value)}`);
    }
  }
  const infinite = JSON.stringify(claims()).replace(/"exp":\d+/, '"exp":1e400'); // parses to Infinity
  const { result } = await signIn({ body: { id_token: idToken(infinite) } });
  assert.deepEqual(result, { ok: false, reason: 'bad_token' });
});

test('both Google issuers, email_verified as the string "true" and the 60 s leeway are accepted', async () => {
  for (const over of [{ iss: 'accounts.google.com' }, { iss: 'https://accounts.google.com' }, { email_verified: 'true' }, { exp: NOW_S - 59 }]) {
    const { result } = await signIn(tokenReply(over));
    assert.deepEqual(result, OK, JSON.stringify(over));
  }
});

test('another verified Google account gives not_admin with its email', async () => {
  const { result } = await signIn(tokenReply({ email: 'someone@else.example' }));
  assert.deepEqual(result, { ok: false, reason: 'not_admin', email: 'someone@else.example' });
});

test('the admin’s email matches in any ASCII case; padding is trimmed from the config, not the token', async () => {
  assert.deepEqual((await signIn(tokenReply({ email: 'oWNER@example.COM' }))).result, { ok: true, email: 'oWNER@example.COM' });
  assert.deepEqual((await signIn(tokenReply({ email: ' owner@example.com ' }))).result,
    { ok: false, reason: 'not_admin', email: ' owner@example.com ' });
  assert.deepEqual((await signIn(undefined, { adminEmail: '  owner@EXAMPLE.com\t' })).result, OK);
});

test('the email check folds ASCII case only, so Unicode lookalikes are not the admin', async () => {
  const kelvin = 'Kate@example.com'; // U+212A KELVIN SIGN in place of the K
  assert.equal(kelvin.toLowerCase(), 'kate@example.com'); // why toLowerCase() must not be used
  const lookalikes = [ // [adminEmail, token email]
    ['kate@example.com', kelvin],
    [kelvin, 'kate@example.com'],
    ['admin@example.com', 'аdmin@example.com'], // U+0430 CYRILLIC SMALL LETTER A
  ];
  for (const [adminEmail, email] of lookalikes) {
    const { result } = await signIn(tokenReply({ email }), { adminEmail });
    assert.deepEqual(result, { ok: false, reason: 'not_admin', email }, `${adminEmail} vs ${email}`);
  }
  const { result } = await signIn(tokenReply({ email: 'ADMIN@EXAMPLE.COM' }), { adminEmail: 'admin@example.com' });
  assert.deepEqual(result, { ok: true, email: 'ADMIN@EXAMPLE.COM' });
});

test('at most 1,000 states are pending: the 1,001st start() drops the oldest', async () => {
  const { auth, calls } = setup();
  const states = Array.from({ length: 1001 }, () => auth.start().state);
  const finishState = (state) => auth.finish({ code: CODE, state, cookieState: state });
  assert.deepEqual(await finishState(states[0]), BAD_STATE);
  assert.equal(calls.length, 0);
  assert.deepEqual(await finishState(states[1]), OK);
  assert.deepEqual(await finishState(states[1000]), OK);
});

test('start() prunes expired states before it applies the cap', async () => {
  const { auth, setTime } = setup();
  setTime(T0 + 3_600_000);
  const keeper = auth.start().state; // the oldest entry, but the last to expire
  setTime(T0); // the clock stepped back
  for (let i = 0; i < 999; i++) auth.start(); // 1,000 pending; these 999 expire at T0 + 10 min
  setTime(T0 + 600_000);
  auth.start(); // prunes the 999 expired states, so the cap does not drop the keeper
  assert.deepEqual(await auth.finish({ code: CODE, state: keeper, cookieState: keeper }), OK);
});

test('configured needs all four values; otherwise start() throws and finish() gives not_configured', async () => {
  assert.equal(setup().auth.configured, true);
  for (const key of ['clientId', 'clientSecret', 'redirectUri', 'adminEmail']) {
    for (const value of [undefined, null, '', '  \t', 42]) {
      const label = `${key}=${JSON.stringify(value)}`;
      const { auth, calls } = setup({ [key]: value });
      assert.equal(auth.configured, false, label);
      assert.throws(() => auth.start(), { name: 'Error', message: 'google sign-in is not configured' }, label);
      assert.deepEqual(await auth.finish({ code: CODE, state: 's', cookieState: 's' }), { ok: false, reason: 'not_configured' }, label);
      assert.equal(calls.length, 0, label);
    }
  }
});

test('timeoutMs must be an integer from 1 to 2 ** 31 - 1, or the constructor throws a TypeError', async () => {
  for (const timeoutMs of ['10000', 1.5, -1, 0, NaN, Infinity, null]) {
    assert.throws(() => setup({ timeoutMs }), TypeError, String(timeoutMs));
  }
  // Above the timer ceiling (as in server/settings.js), Node caps the timer at 1 ms or throws.
  const errorName = (timeoutMs) => { try { setup({ timeoutMs }); return 'none'; } catch (err) { return err.name; } };
  assert.deepEqual([2 ** 31, 2 ** 32].map(errorName), ['TypeError', 'TypeError']);
  assert.doesNotThrow(() => setup({ timeoutMs: 2 ** 31 - 1 })); // the ceiling itself constructs; no timer is run
  for (const options of [{}, { timeoutMs: 20 }]) {
    assert.deepEqual((await signIn(undefined, options)).result, OK, JSON.stringify(options));
  }
});

test('config values are trimmed once, and only the trimmed values are used', async () => {
  const redirect = 'https://x.test/admin/api/oauth/callback';
  const { auth, calls } = setup({
    clientId: ' cid \n', clientSecret: ' secret ', redirectUri: ` ${redirect} `, adminEmail: ' Admin@Example.com ',
    reply: tokenReply({ aud: 'cid', email: 'admin@example.com' }),
  });
  assert.equal(auth.configured, true);
  const { state, url } = auth.start();
  const params = new URL(url).searchParams;
  assert.equal(params.get('client_id'), 'cid');
  assert.equal(params.get('redirect_uri'), redirect);
  assert.deepEqual(await auth.finish({ code: CODE, state, cookieState: state }), { ok: true, email: 'admin@example.com' });
  const form = new URLSearchParams(calls[0].init.body);
  assert.equal(form.get('client_id'), 'cid');
  assert.equal(form.get('client_secret'), 'secret');
  assert.equal(form.get('redirect_uri'), redirect);
});

test('finish() never throws: a fetch that resolves to nothing is google_unreachable, a failing clock server_error', async () => {
  const broken = setup({ fetchFn: async () => null });
  const a = broken.auth.start();
  assert.deepEqual(await broken.auth.finish({ code: CODE, state: a.state, cookieState: a.state }), { ok: false, reason: 'google_unreachable' });
  let clockFails = false;
  const s = setup({ now: () => { if (clockFails) throw new Error('clock'); return T0; } });
  const b = s.auth.start();
  clockFails = true;
  assert.deepEqual(await s.auth.finish({ code: CODE, state: b.state, cookieState: b.state }), { ok: false, reason: 'server_error' });
});

test('no result carries the client secret, the code, the verifier or a token', async () => {
  const echo = `${CLIENT_SECRET} ${CODE}`;
  const replies = [
    tokenReply(), // ok
    tokenReply({ email: 'someone@else.example' }), // not_admin
    tokenReply({ aud: 'someone-else' }), // bad_token
    { status: 400, body: { error: 'invalid_client', error_description: echo } }, // google_refused
    { status: 400, body: { error: echo }, stream: { cancel: async () => { throw new Error(echo); } } }, // google_refused
    { body: { error: echo, access_token: ACCESS_TOKEN } }, // google_bad_response
    { raw: `<html>${echo}</html>` }, // google_bad_response: not JSON
    new Error(echo), // google_unreachable
    { readError: new TypeError(echo) }, // google_unreachable: failed while reading the body
  ];
  const reasons = new Set();
  for (const reply of replies) {
    const { calls, started, result } = await signIn(reply);
    reasons.add(result.reason ?? 'ok');
    const verifier = verifierSent(calls[0]);
    const secrets = [CLIENT_SECRET, CODE, ACCESS_TOKEN, verifier, reply.body?.id_token].filter(Boolean);
    for (const secret of secrets) assert.ok(!JSON.stringify(result).includes(secret), `${result.reason}: ${secret}`);
    assert.ok(!JSON.stringify(started).includes(CLIENT_SECRET));
    assert.ok(!JSON.stringify(started).includes(verifier));
  }
  assert.deepEqual([...reasons].sort(),
    ['bad_token', 'google_bad_response', 'google_refused', 'google_unreachable', 'not_admin', 'ok']);
  const { auth } = setup();
  const { state } = auth.start();
  const refused = await auth.finish({ code: CODE, state, cookieState: 'other' });
  assert.ok(!JSON.stringify(refused).includes(CODE));
});
