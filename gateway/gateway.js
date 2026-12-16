// Go gateway: the one place PeriPrint talks to the Go (Goo, 11q.co) API.
//
// Why this exists: Go is a server-to-server API (no CORS), and 11q.co redirects
// every request coming from Cloudflare Workers, so the call has to leave from
// an ordinary server. The PeriPrint Worker forwards /go/<source>/<gooId> here
// with a shared secret; this forwards to the documented endpoint
// (https://11q.co/static/apidoc.html) and returns the JSON as-is.
//
// Multi-user by design: stateless, each request carries its own Goo ID,
// nothing is stored or logged. The only memory is a sub-second reuse of an
// identical request for the same ID (two phones on one act), never across IDs.
//
// Pure module: createGoGateway({ fetchFn, secret }) returns { handle(req) }
// where req = { method, path, headers } and the result is { status, headers, body }.

import { timingSafeEqual } from 'node:crypto';

export const GO_ORIGIN = 'https://11q.co';
export const GO_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const GO_PATHS = {
  last: (id) => `/api/last/${id}`,
  'last-deleted': (id) => `/pro-api/${id}/last-deleted`,
  autofill: (id) => `/pro-api/${id}/autofill`,
  'last-bd': (id) => `/pro-api/${id}/last-bd`,
  'last-deleted-bd': (id) => `/pro-api/${id}/last-deleted-bd`,
  'live-text': (id) => `/api/live-text/${id}`,
};

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const reply = (status, obj) => ({ status, headers: { ...JSON_HEADERS }, body: typeof obj === 'string' ? obj : JSON.stringify(obj) });

function secretOk(expected, given) {
  if (!expected || typeof given !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createGoGateway({
  fetchFn = (...a) => fetch(...a),
  secret = '',
  now = () => Date.now(),
  timeoutMs = 8000,
  reuseMs = 300,     // identical request within this window shares one upstream answer
  maxInFlight = 100, // hard cap on simultaneous calls to Go
} = {}) {
  const recent = new Map(); // upstream URL -> { at, promise }
  let inFlight = 0;

  // Cloudflare in front of 11q.co sometimes answers the first request on a new
  // connection with a bot challenge (403 HTML, cf-mitigated: challenge); the
  // next request goes through. Go's own errors are always JSON.
  const isChallenge = (res) => res.headers.get('cf-mitigated') === 'challenge'
    || ([403, 429, 503].includes(res.status) && /text\/html/i.test(res.headers.get('content-type') || ''));

  async function callGo(url) {
    try {
      for (let attempt = 0; ; attempt++) {
        const res = await fetchFn(url, {
          headers: { accept: 'application/json', 'user-agent': 'PeriPrint' },
          redirect: 'manual', // the API never redirects; a redirect means Go refused us
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status >= 300 && res.status < 400) {
          return reply(502, { error: 'go_redirected', status: res.status, location: res.headers.get('location') || '' });
        }
        if (isChallenge(res)) {
          await res.text().catch(() => {}); // drain so the connection is reused
          if (attempt === 0) continue;
          return reply(502, { error: 'go_challenged', status: res.status });
        }
        return reply(res.status, await res.text());
      }
    } catch {
      return reply(502, { error: 'go_unreachable' });
    }
  }

  function sweep(t) {
    if (recent.size < 500) return;
    for (const [k, v] of recent) if (t - v.at > reuseMs) recent.delete(k);
  }

  async function handle({ method = 'GET', path = '/', headers = {} } = {}) {
    const pathname = String(path).split('?')[0];
    if (pathname === '/healthz') return reply(200, { ok: true });
    if (!secret) return reply(503, { error: 'gateway_not_configured' });
    if (!secretOk(secret, headers['x-gateway-secret'])) return reply(401, { error: 'unauthorized' });
    if (method !== 'GET') return reply(405, { error: 'GET only' });

    const [, root, source, id, extra] = pathname.split('/');
    const toPath = GO_PATHS[source];
    if (root !== 'go' || !toPath || !GO_ID.test(id || '') || extra !== undefined) return reply(404, { error: 'bad go path' });

    const url = GO_ORIGIN + toPath(id);
    const t = now();
    const hit = recent.get(url);
    if (hit && t - hit.at <= reuseMs) return hit.promise;

    if (inFlight >= maxInFlight) return reply(503, { error: 'gateway_busy' });
    inFlight++;
    const promise = callGo(url).finally(() => { inFlight--; });
    recent.set(url, { at: t, promise });
    sweep(t);
    return promise;
  }

  return { handle };
}
