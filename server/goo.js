// Goo fetcher: one HTTP call to the Goo (11q.co) API for one source and one
// Goo ID, from the server with the partner User-Agent. Returns Goo's parsed
// JSON as-is, or a synthetic { error } object that readGo already understands.
// The user-agent is a secret: it is only ever sent as a header, never logged.

import { GO_PATHS, GO_ID_RE } from '../src/integrations/goSources.js';

export function createGooFetcher({
  fetchFn = (...a) => fetch(...a),
  origin,
  userAgent,
  timeoutMs = 8000,
  onCall = () => {},
}) {
  // Counters are best-effort: an onCall error never changes the result or the count.
  const report = (r) => { try { onCall(r); } catch { /* ignore */ } };
  const base = String(origin || '').replace(/\/+$/, '');

  // Cloudflare in front of Goo sometimes answers the first request on a new
  // connection with a bot challenge (403 HTML, cf-mitigated: challenge); the
  // next request goes through. Goo's own errors are always JSON.
  const isChallenge = (res) => res.headers.get('cf-mitigated') === 'challenge'
    || ([403, 429, 503].includes(res.status) && /text\/html/i.test(res.headers.get('content-type') || ''));

  async function fetchSource(source, gooId) {
    if (!Object.hasOwn(GO_PATHS, source)) throw new TypeError('unknown Goo source');
    if (typeof gooId !== 'string' || !GO_ID_RE.test(gooId)) throw new TypeError('invalid Goo ID');
    const url = base + GO_PATHS[source](gooId);

    for (let attempt = 0; ; attempt++) {
      let res;
      let text;
      try {
        res = await fetchFn(url, {
          headers: { accept: 'application/json', 'user-agent': userAgent },
          redirect: 'manual', // the API never redirects; a redirect means Goo refused us
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status >= 300 && res.status < 400) {
          await res.text().catch(() => {}); // drain so the connection is released
          report({ ok: false, challenge: false });
          return { error: 'go_redirected', status: res.status };
        }
        text = await res.text(); // also drains the body so the connection is reused
      } catch {
        report({ ok: false, challenge: false });
        return { error: 'go_unreachable' };
      }
      if (isChallenge(res)) {
        report({ ok: false, challenge: true });
        if (attempt === 0) continue;
        return { error: 'go_challenged', status: res.status };
      }
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        report({ ok: false, challenge: false });
        return { error: 'go_bad_json', status: res.status };
      }
      if (json === null || typeof json !== 'object' || Array.isArray(json)) {
        report({ ok: false, challenge: false });
        return { error: 'go_bad_json', status: res.status };
      }
      report({ ok: res.status >= 200 && res.status < 300, challenge: false });
      return json;
    }
  }

  return { fetchSource };
}
