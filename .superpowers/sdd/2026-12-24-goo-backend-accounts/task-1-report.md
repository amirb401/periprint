# Task 1 report

Implemented: src/integrations/goSources.js (GO_ID_RE, GO_SOURCES, sourceFor, fieldsFor, defaultFieldFor, validField, readGo moved verbatim; GO_PATHS copied from gateway minus live-text). go.js imports and re-exports those seven names; GoWatcher/goUrl/goFetchUrl stay. gateway/ untouched.
Tests: readGo/fieldsFor/defaultFieldFor cases (incl. gateway hiccups, redirect) moved to tests/goSources.test.mjs plus the two GO_PATHS tests; removed from go.test.mjs (import trimmed to GoWatcher, goUrl).
RED: `node --test tests/goSources.test.mjs` -> ERR_MODULE_NOT_FOUND goSources.js (expected, module absent). pass 0 / fail 1.
GREEN: same command -> tests 6, pass 6, fail 0. `npm test` -> tests 163, pass 163, fail 0.
Files: src/integrations/goSources.js (new), src/integrations/go.js, tests/go.test.mjs, tests/goSources.test.mjs (new).
Self-review: diff reviewed; no network calls; no behaviour change. No concerns.

## Fix report (review cycle 1)
Changed: collapsed double blank line in tests/go.test.mjs; added blank line between last two tests in tests/goSources.test.mjs; added `assert.equal('live-text' in GO_PATHS, false);` to the GO_PATHS test.
Command: `node --test tests/goSources.test.mjs tests/go.test.mjs` -> output:
    # tests 15
    # pass 15
    # fail 0
