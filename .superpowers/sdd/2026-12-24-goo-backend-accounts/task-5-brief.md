### Task 5: Goo fetcher

**Files:**
- Create: `server/goo.js`
- Test: `tests/server-goo.test.mjs` (port the relevant cases from `tests/gateway.test.mjs`)

**Interfaces:**
- Consumes: `GO_PATHS` (Task 1).
- Produces: `createGooFetcher({ fetchFn, origin, userAgent, timeoutMs = 8000, onCall }) → { fetchSource(source, gooId) → Promise<object> }`. The result is Go's parsed JSON, or a synthetic `{ error: 'go_redirected', status } | { error: 'go_challenged', status } | { error: 'go_unreachable' } | { error: 'go_bad_json', status }`. `readGo` already maps the first three; add `go_bad_json` → "Bad response from Go", non-fatal, `net: true`, in `goSources.js`. `onCall({ ok, challenge })` is called once per HTTP attempt (feeds `bumpGooCalls`).

- [ ] **Step 1: Write failing tests** (fake `fetchFn` as in `gateway.test.mjs`): sends `user-agent: <userAgent>`, `accept: application/json`, `redirect: 'manual'` to `origin + GO_PATHS[source](id)`; a 302 → `go_redirected`; 403 text/html then 200 → JSON returned, 2 calls, `onCall` saw `challenge: true` once; two challenges → `go_challenged`; a throw → `go_unreachable`; a Go error JSON (`{ error: 'Invalid goo_id' }`, status 404) is returned as-is.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** (the challenge detection is the same as `gateway.js` `isChallenge`).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(server): Goo fetcher with partner UA and challenge retry"`

---

