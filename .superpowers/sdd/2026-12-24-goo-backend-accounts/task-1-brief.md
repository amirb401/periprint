### Task 1: Shared Goo source module

**Files:**
- Create: `src/integrations/goSources.js`
- Modify: `src/integrations/go.js` (re-export from goSources; removed in Task 13)
- Test: `tests/goSources.test.mjs`

**Interfaces:**
- Produces: `GO_ID_RE`, `GO_SOURCES` (unchanged shape), `GO_PATHS` (key → `(id) => path`, moved from `gateway/gateway.js`), `sourceFor(key)`, `fieldsFor(key)`, `defaultFieldFor(key)`, `validField(source, field)`, `readGo(source, json, field) → { sig, value, error, fatal, net? }` (moved verbatim from `go.js`, including its error-string mapping).

- [ ] **Step 1: Write the failing test** `tests/goSources.test.mjs`. Move the `readGo` / `fieldsFor` / `defaultFieldFor` cases from `tests/go.test.mjs` here (import from `goSources.js`) and add:

```js
test('GO_PATHS matches the documented Go endpoints', () => {
  assert.equal(GO_PATHS.last('12'), '/api/last/12');
  assert.equal(GO_PATHS['last-deleted']('12'), '/pro-api/12/last-deleted');
  assert.equal(GO_PATHS.autofill('12'), '/pro-api/12/autofill');
  assert.equal(GO_PATHS['last-bd']('12'), '/pro-api/12/last-bd');
  assert.equal(GO_PATHS['last-deleted-bd']('12'), '/pro-api/12/last-deleted-bd');
});
test('every GO_SOURCES key has a path', () => {
  for (const k of Object.keys(GO_SOURCES)) assert.equal(typeof GO_PATHS[k], 'function', k);
});
```

- [ ] **Step 2: Run** `node --test tests/goSources.test.mjs`. Expected: FAIL (module not found).
- [ ] **Step 3: Create `goSources.js`** by moving the definitions. `go.js` imports them and re-exports `GO_ID_RE, GO_SOURCES, sourceFor, fieldsFor, defaultFieldFor, validField, readGo` so nothing else changes yet. `GO_PATHS` omits `live-text` (no UI uses it).
- [ ] **Step 4: Run** `npm test`. Expected: all PASS (including the old `go.test.mjs`).
- [ ] **Step 5: Commit** `git commit -m "refactor: move Goo source table to shared goSources module"`

---

