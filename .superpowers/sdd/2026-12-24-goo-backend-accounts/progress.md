# SDD ledger — plan: C:/Users/amir.blizovsky/orca/workspaces/periprint/PeriPrint/docs/superpowers/plans/2026-12-24-goo-backend-accounts.md

Spec: docs/superpowers/specs/2026-12-24-goo-backend-accounts-design.md (read; binding authority)
Branch: amirb401/PeriPrint (worktree), start HEAD 5b19319

## User rules for this run (override skill defaults)
- Per task: ONE fresh implementer, then TWO independent review cycles (cycle 1 = task reviewer + fix loop; cycle 2 = fresh independent reviewer on the full task diff + fix loop). Next task only when both cycles end with no issues AND every test in the task passes (controller re-runs the tests before marking complete).
- Any reviewer issue that is not a clear, in-plan fix -> STOP and ask the user before continuing.
- NEVER call POST /api/thump/<id>. (No real Goo calls at all from agents; tests use fake fetch.)
- STOP before Task 14 (deploy/cutover) and tell the user what is needed.

## Pre-flight scan (2026-12-24)

### Cross-task rows
| Tasks | Produces vs consumes | Finding |
|---|---|---|
| T1-T5 | goSources.readGo / T5 adds go_bad_json mapping | T5 Files list omits goSources.js, but its Interfaces text requires the edit -> R1 |
| T1-T6 | readGo/sourceFor/validField/defaultFieldFor | consistent |
| T1-T2 | GO_ID_RE used by setGooId | consistent (server imports ../../src/integrations/goSources.js) |
| T1-T10 | GO_PATHS in goSources vs gateway/gateway.js copy | gateway/ deleted in T10 -> R2 |
| T1-T13 | go.js re-exports; go.test.mjs keeps GoWatcher/goUrl cases until T13 deletes both | consistent |
| T2-T3 | readSettings/writeSettings | consistent (values JSON-encoded) |
| T2-T4 | users/codes/devices/events repos | consistent |
| T2-T7 | setGooId -> gooIdResult; touchDevice/touchUser | consistent |
| T2-T9 | listUsers etc. | spec Users list needs device + flags; T11 needs them from T9 routes only; T9 GET users silent -> R8 |
| T2-T10 | purgeEvents / bumpGooCalls units; id types | unit of `minute` and id types unstated -> R3 |
| T3-T6/T7/T9/T10 | getSettings(db) vs injected getSettings in hub/session/eventLog | arity mismatch -> R4 |
| T3-T9 | updateSettings via PATCH settings | consistent; numeric typing unstated -> R19 |
| T4-T7 | activate/authenticate with the session nonce | consistent; reason name `goo_user_revoked` kept verbatim |
| T5-T6 | fetchSource synthetic errors -> readGo | consistent with R1 |
| T5-T10 | onCall({ok, challenge}) -> counters | `ok` semantics unstated -> R5 |
| T6-T7 | hub.arm replaces same-user same-source watch vs session refuses count >= maxWatches | CONFLICT: with maxWatches 1 a same-source re-arm is refused before the hub can replace -> R6 |
| T6-T9 | hub.setKillSwitch vs getSettings().killSwitch | source of truth unstated -> R7 |
| T7-T9 | registry.get().pushAccount/kick | consistent |
| T7-T10 | createSession has no injected timers but a 10 s auth timeout is tested | -> R9 |
| T7-T12 | wire protocol | fired pushed live stays pending until ack -> duplicate on reconnect before ack -> R10; GooClient.arm while armed -> R11 |
| T9-T10 | GET settings masks GOO_PARTNER_UA but createAdminApi has no UA input | -> R12 |
| T9-T11 | routes only | covered by R8 |
| T10-T14 | render.yaml old gateway entry | gateway/ deleted in T10 -> R13 |
| T12-T13 | DEFAULT_BACKEND_URL referenced by T13, not listed in T12 Produces; canPersistKeys sync vs store 'opening' | -> R14, R15 |

### Per-task self-consistency rows
| Task | Finding |
|---|---|
| T1 | tests vs code consistent; "move" cases + old go.test.mjs still passes = consistent |
| T2 | three test bodies are comment stubs -> implementer must write real assertions; code regex matches the 31-char alphabet |
| T3 | consistent |
| T4 | consistent |
| T5 | Files list omits goSources.js (R1) |
| T6 | consistent apart from R7 |
| T7 | timers (R9); spec event `goo_id_set` not logged anywhere in plan -> R17 |
| T8 | RFC 6238 SHA-1 vectors correct (59s->94287082, 1111111109s->07081804) |
| T9 | UA input (R12); spec must-cover "session expiry" missing from T9 tests -> R18; flags (R8) |
| T10 | render.yaml (R13); e2e needs a ws client in tests/ (import from server/node_modules) |
| T11 | manual check needs an authenticator -> compute TOTP from the printed secret with server/admin/totp.js and drive Chrome via chrome-devtools MCP |
| T12 | R10, R11, R14, R15, R16 (`revoked` has no human text) |
| T13 | manual check needs a real Goo search from another device + the partner UA (user-only) -> R21 |
| T14 | user-only; stop before it |
| all | Global Constraints allow the node:sqlite ExperimentalWarning on Node 22, which the reviewer rubric would call noise -> R20 |

### Rulings
- R1: T5 also edits src/integrations/goSources.js (go_bad_json -> "Bad response from Go", fatal false, net true) and adds a test for that mapping — plan Interfaces text mandates it — cost if wrong: trivial.
- R2: T1 copies GO_PATHS (without live-text) into goSources.js and leaves gateway/ untouched (deleted in T10) — gateway is a separate Render root — cost: none.
- R3: All table ids are INTEGER PRIMARY KEY (codes: TEXT PK = normalised 12-char code). goo_calls.minute = epoch ms floored to the minute (Math.floor(ts/60000)*60000); gooCallsSince takes the same unit — "Timestamps are ms integers" — cost: rework in T9/T11 if changed.
- R4: Every injected `getSettings` (hub, session, createEventLog) is a zero-arg function returning the Task 3 shape; index.js passes `() => getSettings(db)` — plan says hub consumes "getSettings shape" — cost: trivial.
- R5: onCall ok = the attempt got a 2xx response with parseable JSON; everything else (redirect, challenge, non-2xx, bad JSON, throw) is ok:false; challenge attempts are {ok:false, challenge:true}; a thrown fetch still calls onCall once — counters feed calls/errors/challenges — cost: chart semantics only.
- R6: Session's maxWatches check counts the user's watches EXCLUDING one on the same source (hub.arm replaces it) — spec limit is "concurrent watches"; a replace keeps concurrency unchanged — cost: small.
- R7: hub keeps an internal kill flag set by setKillSwitch(on); on=true disarms all (why kill_switch); arm() refuses when the flag OR getSettings().killSwitch is true — T6 test requires setKillSwitch alone to refuse; settings stay authoritative after restart — cost: small.
- R8: T9 GET users rows include the active device (platform, last_seen_at) and 7-day flags {codeReuse, gooIdTaken, authFail, limitHit} (goo_id_taken counted on the requester AND on detail.otherUserId); GET users/:id includes the same flags. T9 may add the needed query to server/repo/events.js — spec Users list + T11 flags + "consumes T9 routes only" — cost: T9/T11 rework.
- R9: createSession also takes setTimer/clearTimer (default setTimeout/clearTimeout) — plan architecture "injected clock/fetch/timers"; needed for the auth-timeout test — cost: none.
- R10: GooClient dedupes fired ids (an id being handled or already acked is not fired again) — spec "delivered once"/Review Focus 2 — cost: none.
- R11: GooClient.arm while armed disarms the current watch first (mirrors GoWatcher.arm) — "same consumer surface as GoWatcher" — cost: small.
- R12: createAdminApi also takes `gooPartnerUa` (string, may be empty) for the masked GET settings value — route needs it — cost: none.
- R13: T10 replaces the old gateway service in render.yaml with periprint-backend (gateway/ is deleted in the same task); DEPLOY.md says the old live Render service is deleted by hand later (T14 Step 6) — cost: config only; flag to user at T14.
- R14: T12 exports DEFAULT_BACKEND_URL = 'https://periprint-backend.onrender.com' (placeholder, real URL in T14). The backend URL is an origin (http/https/ws/wss) like relayUrl; GooClient maps http->ws, https->wss and appends /ws — mirrors relay client — cost: small.
- R15: canPersistKeys(store) = store?.kind === 'indexeddb' (strict; 'opening' -> false, callers await store.ready first). GooClient.activate refuses {ok:false, reason:'no_storage'} when !canPersistKeys(store) — Review Focus 1 "pinned in Task 12" — cost: small.
- R16: `revoked` human text: "Your PeriPrint account is closed: <detail>. Contact support." (": <detail>" omitted when empty, same for suspended) — spec "clear messages for each refusal" — cost: copy only; tell user.
- R17: Session logs `goo_id_set` on a successful setGooId — spec event list — cost: none.
- R18: T9 adds an expired-session -> 401 test — spec Testing must-cover — cost: none.
- R19: Numeric settings must be integers (Number.isInteger) >= 1, pollMs >= 1000; booleans only for killSwitch/storeValues — "wrong types" — cost: trivial.
- R20: Reviewers get the Global Constraints verbatim, which allow the node:sqlite ExperimentalWarning on Node 22 — binding constraint, not a pre-judgment — cost: none.
- R21: T13's manual check runs against a local fake Goo origin (GOO_ORIGIN) driven via chrome-devtools; the real-Goo search on another device needs the user + partner UA and is raised at the T14 stop (T14 Step 4 repeats it on real phones) — cost: real-Goo check delayed to T14.

## Model plan
- Implementers: sonnet for T1,T2,T3,T4,T5,T8,T10,T11; opus for T6,T7,T9,T12,T13.
- Review cycle 1: sonnet (opus for T6,T7,T9,T12,T13). Review cycle 2: opus (sonnet for T1,T3,T5). Scoped re-reviews: sonnet.

## Progress
Task 1: dispatched (BASE 5b19319, implementer sonnet, agent a4248454f46fba6e6)
Task 1: implementer DONE 17e2ccd (163/163); cycle 1 review dispatched (sonnet, agent a040ef07d35a2b73e, package review-5b19319..17e2ccd.diff)
Task 1: cycle 1 review = Approved, spec ✅, 0 Critical/Important, 3 Minor (whitespace x2, no live-text guard). ⚠️ (UI callers of go.js) resolved by controller: go.js exports every name src/ui/integrations.js imports (checked via node import).
Task 1: cycle 1 fix round 1 dispatched (resume implementer) for the 3 minors — user rule: both cycles must end with no issues
Task 1: fix round 1/5 (3 addressed, 0 open — minors: whitespace x2, live-text guard; commits 17e2ccd..211bc24). Cycle 1 CLEAN.
Task 1: cycle 2 review (sonnet, independent) = Approved, spec ✅, 0 Critical/Important. 2 Minor are no-action notes owned by later tasks: GO_PATHS duplicated in gateway/gateway.js until T10 deletes gateway/; go.js header text until T13 deletes go.js. ⚠️ (GoWatcher still uses imported readGo/sourceFor/GO_ID_RE) resolved: go.test.mjs GoWatcher tests pass in the full suite. Cycle 2 CLEAN.
Task 1: controller ran npm test -> 163/163 pass
Task 1: complete (commits 5b19319..211bc24, review clean x2)

## Rulings added before Task 2
- R22: users repo also exports findUserByGooId(db, gooId) -> row|null (trimmed) — T7 must log goo_id_taken with detail.otherUserId and all SQL lives in repo files — cost: none.
- R23: useCode(db, code, deviceId, now) also fills activation_codes.user_id from the device's user when the code had none — T4 logs code_reuse "on the code's user" and the console shows "used by whom" — cost: small.
- R24: queryEvents/listAudit `before` is an id cursor (exclusive), rows ORDER BY id DESC (newest first) — stable pagination for T9/T11 — cost: small.
- R25: createAdmin returns true when created, false when an admin already exists (no throw) — T8 CLI prints the refusal — cost: trivial.
- R26: setGooId/adminSetGooId take an optional trailing `now = Date.now()` for goo_id_locked_at — plan signature has no now — cost: none.
Task 2: dispatched (BASE 211bc24, implementer sonnet, agent a45a93ea9d78ee79b)
Task 2: implementer DONE 21a7dea (175/175). Controller verified WAL on a file DB (journal_mode=wal, foreign_keys=1, user_version=1, reopen idempotent).
Task 2: cycle 1 review (sonnet) = Approved, spec ✅, 0 Critical/Important, 7 Minor. Triage: clear in-plan -> fix round 1 (useCode single-use guard + bool; bumpGooCalls floors minute; settings/purge use tx(); activation_codes.channel CHECK; tests for COALESCE keep-path, partial-index insert, empty patch). ⚠️ import path from repo root = plan design (T10 rootDir unset) — no action.
Task 2: Ruling: setGooId/adminSetGooId on a nonexistent user returns 'ok' (0 rows) — plan return set has no not-found; carry to T9: admin routes 404 on unknown user ids before calling repo functions — cost: none.
Task 2: cycle 1 fix round 1 dispatched (resume implementer a45a93ea9d78ee79b)
Task 2: fix round 1/5 (5 addressed, 0 open; commits 21a7dea..8bd1ac0). Re-review new Minor: tx() BEGIN IMMEDIATE not re-entrant — controller confirmed addDevice uses tx(), and T4 activate needs one transaction around addDevice -> load-bearing, clear in-plan fix.
Task 2: fix round 2 dispatched (re-entrant tx() via db.isTransaction + nested/rollback tests)
Task 2: fix round 2/5 (1 addressed, 0 open; commits 8bd1ac0..d1e7b96). Re-review new Minor: db.isTransaction needs Node >=22.16 but server/package.json engines is ">=22.5" (plan-verbatim). Fix would change a plan-mandated value -> NOT clearly in-plan -> asking user (recommend engines ">=22.16"; note flagless node:sqlite already needs >=22.13).
Task 2: cycle 2 dispatched on 211bc24..d1e7b96 in parallel with the user question (still within Task 2)
Task 2: USER DECISION (2026-12-24): engines bump approved ("Bump to >=22.16"). Applied as "^22.16.0 || >=24" because isTransaction is absent in the EOL 23.x line (cycle 2 reviewer) — same minimum, tell user.
Task 2: cycle 2 review (opus) = Needs fixes: spec ❌ createAdmin INSERT OR IGNORE swallows NOT NULL (Important); Minors: engines, flat nested tx (-> SAVEPOINT), unconditional ROLLBACK, revokeCode guard, Object.hasOwn state, setGooId unknown user (-> throw; supersedes earlier "leave" ruling since two reviewers flagged it; T9 still 404s), DRY revokeDevices, tests (file WAL/reopen, LIKE escape, locked keeps lock ts), .assetsignore server/ now, raw test output. ⚠️ goo_id case sensitivity -> asking user (not in plan). ⚠️ .assetsignore -> folded into fix. ⚠️ raw output -> requested.
Task 2: cycle 2 fix round 1 dispatched (resume implementer)
Carry to T4: inside activate's transaction, a false from useCode (or any refusal after writes) must THROW to roll back; never return early inside tx().
Task 2: cycle 2 fix round 1 done (1af5869, 26/26 repo, 189/189 full). Implementer choices: unknown listCodes state = no filter (tested); unknown-user throw runs before the invalid check.
Task 2: USER DECISION (2026-12-24): Goo IDs normalised to LOWERCASE on write and lookup ("Lowercase everything"; user saw the caveat that it only works if Goo ignores case). Carry to T7 (account.gooId is lowercase; setGooId tests), T13 (PWA shows the stored lowercase ID), T14 (verify on real Goo that lowercase polling works).
Task 2: cycle 2 fix round 2 dispatched (lowercase Goo IDs)
Task 2: cycle 2 fix round 2 done (5ee715d). Scoped re-review (sonnet) of d1e7b96..5ee715d: all 12 findings ADDRESSED, no new breakage. Cycle 2 CLEAN.
Task 2: controller ran npm test -> 190/190 pass
Task 2: complete (commits 211bc24..5ee715d, review clean x2; 2 user decisions: engines ^22.16.0||>=24, lowercase Goo IDs)

## Rulings added before Task 3
- R27: effectiveLimits applies a user override only when it is an integer >= 1; otherwise the global value — defense in depth with R19 (T9 validates PATCH users limits) — cost: trivial.
- R28: createLimiter prunes expired hits on each call and deletes keys whose window is empty (no unbounded growth) — cost: none.
Task 3: dispatched (BASE 5ee715d, implementer sonnet, agent a56a9e8271589c1aa)
Task 3: implementer DONE 0f0cf48 (194/194); commit has only server/limits.js, server/settings.js, tests/server-settings.test.mjs
Task 3: cycle 1 review (sonnet) = Approved, spec ✅, 0 Critical/Important, 4 Minor -> all clear in-plan -> fix round 1 (refused-not-recorded test; drop dead branch + 60 s sweep with size() seam; timer caps; assert.equal; raw output).
- R29: timer-derived settings capped so ms <= 2^31-1 (pollMs<=2147483647, graceSeconds<=2147483, maxArmMinutes<=35791, firedHoldMinutes<=35791); effectiveLimits ignores an over-cap maxArmMinutes override — Node clamps larger setTimeout delays to 1 ms, which would poll Goo every ms (violates the 1000 ms floor's intent) — cost: none.
- R30: limiter sweeps all keys at most once per 60 s of the injected clock; size() test seam — R28 "no unbounded growth" — cost: none.
Task 3: cycle 1 fix round 1 dispatched (resume implementer a56a9e8271589c1aa)
Task 3: fix round 1 done (0d8e0e5, 7/7 focused, 197/197 full). MockTimers ExperimentalWarning is pre-existing (tests/relay.test.mjs at 5b19319), not from this task.
Task 3: fix round 1/5 (5 addressed, 0 open; commits 0f0cf48..0d8e0e5). Cycle 1 CLEAN. Cycle 2 dispatched (sonnet) on 5ee715d..0d8e0e5.
Task 3: cycle 2 review (sonnet) = Approved, spec ✅, 0 Critical/Important, 4 Minor -> all clear in-plan -> cycle 2 fix round 1 (no entry on refusal; tests: live key survives sweep, non-object patch, at-cap persisted; Number.isSafeInteger; getSettings applies only known+valid stored keys via shared validValue).
Task 3: cycle 2 fix round 1 dispatched
Task 3: cycle 2 fix round 1/5 (4 addressed, 0 open; commits 0d8e0e5..2605f11). Scoped re-review clean. Cycle 2 CLEAN.
Task 3: controller ran npm test -> 200/200 pass
Task 3: complete (commits 5ee715d..2605f11, review clean x2)

## Rulings added before Task 4
- R31: verifySignature accepts only an EC prime256v1 (P-256) SPKI key and a 64-byte IEEE-P1363 signature; anything else -> false — global constraint "ECDSA P-256 / SHA-256 ... 64 bytes" — cost: none.
- R32: activate/authenticate never throw on hostile input: non-string code/publicKey/sig/name/email -> bad_input (publicKey/sig -> bad_signature via verifySignature false); deviceId must be a positive safe integer else unknown_device (no DB call); platform truncated to 200 chars (not refused) — cost: none.
- R33: activate does every refusal check before any write; the code_reuse event on code_used must persist (commit it, do not roll it back); any failure after writes have started (e.g. useCode returns false in a race) THROWS so tx() rolls everything back — carries the T2 note — cost: none.
Task 4: dispatched (BASE 2605f11, implementer sonnet, agent a440b8170ae144cfa)
Task 4: implementer DONE 3f4f34b (13/13 auth, 213/213 full); concerns are observations (blank name/email for existing user = not given; claimed deviceId logged when a safe integer)
Task 4: cycle 1 review (sonnet) = Approved, spec ✅, 0 Critical/Important, 4 Minor -> all clear in-plan -> fix round 1 (name/email checks after code checks; !user guard; reads+checks inside tx; tests: non-string publicKey/sig/nonce, suspended user activation, messy code, non-string name + revoked code). ⚠️ events.device_id no FK = intended (T2 schema, logs). ⚠️ normalisation: controller confirmed getCode and useCode both normalise; test (d) added.
Task 4: cycle 1 fix round 1 dispatched (resume implementer a440b8170ae144cfa)
Task 4: fix round 1/5 (4 addressed, 0 open; commits 3f4f34b..e28edf2). Cycle 1 CLEAN. Cycle 2 dispatched (opus) on 2605f11..e28edf2.
Task 4: cycle 2 review (opus) = Approved, spec ✅, 0 Critical/Important, 5 Minor -> all clear in-plan -> cycle 2 fix round 1 (secp256k1 test; canonical base64url key+sig; rollback test asserts message+unspent; tests for revoked-user unchanged, missing-user guard, platform, event count; signature checked before device_revoked; raw output).
Task 4: ⚠️ resolved: auth_fail logging on malformed deviceId is intended (R32 meant no DB lookup with the bad value); "checked first" = before the code lookup (signature still first).
Carry to T7: per-connection newNonce(), used at most once, never taken from the client; failed auth/activate closes the socket.
Task 4: OPEN QUESTION for user (affects T7, not in plan): per-IP limit on failed auth/activate attempts to stop event-table spam.
Task 4: cycle 2 fix round 1 dispatched
- R34: authenticate order becomes unknown_device -> bad_signature -> device_revoked -> suspended/revoked (signature before revealing revocation) — plan lists reasons, not order; no UX change for the real phone — cost: none.
Task 4: USER DECISION (2026-12-24): per-IP limit on failed auth/activate in the session (T7): after 20 failures from one IP within 15 min, refuse further attempts from that IP for the rest of the window; write ONE limit_hit event per window instead of a row per attempt.
Task 4: cycle 2 fix round 1 done (fe50f17, 22/22 auth, 222/222 full)
Task 4: cycle 2 fix round 1/5 re-review: 6 addressed; new Minor: key-side canonical tests don't exercise the round-trip (A-prefix is valid b64url) -> cycle 2 fix round 2 dispatched ('!' prefix).
Task 4: cycle 2 fix round 2/5 (1 addressed, 0 open; commits fe50f17..e65b92f). Cycle 2 CLEAN.
Task 4: controller ran npm test -> 222/222 pass
Task 4: complete (commits 2605f11..e65b92f, review clean x2; user decision recorded for T7 auth limit)

## Rulings added before Task 5
- R35: fetchSource throws TypeError for an unknown source key or a gooId failing GO_ID_RE (programming error; the hub validates source at arm and gooId comes from the DB) — keeps path injection impossible — cost: none.
- R36: no `location` field in go_redirected (plan shape is { error, status }); the body is drained before a retry; the user-agent is never logged — cost: none.
Task 5: dispatched (BASE e65b92f, implementer sonnet, agent a71148250649be54c)
Task 5: implementer DONE 3ea6e6e (20/20 focused, 236/236 full)
Task 5: cycle 1 review (sonnet) = Approved, spec ✅, 0 Critical/Important, minors -> fix round 1 (drain 3xx body; non-object JSON -> go_bad_json (brief type is object; supersedes R5's "as-is" for non-objects); tests: 500 onCall, timeout, challenge+throw, challenge+302, UA never in results). Redirect-fake body '' = adequate, no action.
Task 5: cycle 1 fix round 1 dispatched
Task 6 rulings pre-written: .superpowers/sdd/2026-12-24-goo-backend-accounts/task-6-rulings.md (pushes owned by hub, disarm texts, supersession of in-flight arms, ordering guard by fetch sequence, backoff never faster than pollMs, per-subscriber goo_error, no disarm event on fatal/replacement, stopAll silent).
Task 5: fix round 1/5 (3 addressed, 0 open; commits 3ea6e6e..447fcd4). Cycle 1 CLEAN. Cycle 2 dispatched (sonnet) on e65b92f..447fcd4.
Task 5: cycle 2 review (sonnet) = Approved, spec ✅, 0 Critical/Important, 3 Minor -> triage: (1) redirect-branch onCall sits inside the try, so a throwing onCall is called twice and becomes go_unreachable -> fix: wrap onCall once so its errors are swallowed on every path (fetchSource never rejects for valid input, the contract task-6-rulings.md relies on; counters are best-effort); (2) userAgent unvalidated -> R37 (no T5 change); (3) tests: real AbortSignal.timeout with a small timeoutMs; assert onCall sequence in challenge-then-redirect. ⚠️ GO_ID_RE/GO_PATHS exports + no live-text: covered by T1's goSources tests (211bc24 guard) — resolved.
- R37: no userAgent guard in createGooFetcher — plan T10 (index.js env) already says a missing GOO_PARTNER_UA warns and refuses every arm/peek with "Goo isn't configured on the server", so fetchSource is never reached without a UA; a constructor throw would break that startup path — carry to T10: the refusal must happen before any fetch — cost: none.
Task 5: cycle 2 fix round 1 dispatched (resume implementer a71148250649be54c)
Task 5: cycle 2 fix round 1/5 (3 addressed, 0 open — best-effort onCall wrapper on every path, real AbortSignal.timeout test, onCall sequence asserted; commits 447fcd4..fc25597). Scoped re-review (sonnet) clean. Cycle 2 CLEAN.
Task 5: minor (deferred): onCall wrapper swallows only sync throws; an async onCall's rejection would be unhandled — carry to T10: onCall stays synchronous (bumpGooCalls is sync DatabaseSync).
Task 5: controller ran npm test -> 244/244 pass (allowed warnings only)
Task 5: complete (commits e65b92f..fc25597, review clean x2)
Task 6: dispatched (BASE fc25597, implementer opus, agent ae60ac11cccfdd1d7)
Task 7 rulings pre-written: .superpowers/sdd/2026-12-24-goo-backend-accounts/task-7-rulings.md. Summary:
- R38: createSession also takes gooConfigured (default true); false -> arm "state error Goo isn't configured on the server", peek peekResult error same text, before limits — plan T10 env bullet needs a seam in the session; T10 passes !!GOO_PARTNER_UA — cost: none.
- R39: per-IP failed-auth guard (user decision) implemented with a new limiter.count(key, windowMs) (non-recording) in server/limits.js; blocked attempts get refused {reason:'too_many_attempts'} + 4401 without calling activate/authenticate; one limit_hit per window via a max-1 limiter key — limiter.hit records, so a non-recording check is needed — cost: small; T12 needs a human text for too_many_attempts.
- R40: createEventLog never throws (console.error metadata only); auth_ok throttle Set bounded at 10,000 connIds — logging must not break the hub's fire path — cost: none.
- R41: before auth, non-auth messages get error {reason:'not_authenticated'} (socket stays open); malformed -> error bad_message — a client race must not look like an account refusal (T12 stops reconnecting on some refusals) — cost: none.
- R42: peek refused during the kill switch ('Goo is paused by PeriPrint right now'), checked before the limiter — kill switch stops Goo traffic — cost: none.
- R43: session object also exposes replaced() (close 4003, no hub/registry change), ip/deviceId/userId — Review Focus 3 + T10 can add ip to hub events — cost: none.
- R44: setGooId ok -> gooIdResult then pushAccount() (client sees the stored lowercase id + lock) — user decision lowercase IDs — cost: none.
Carry to T10: hub logEvent wrapper adds ip from registry.get(userId)?.ip (spec: each event records IP); onCall stays sync; gooConfigured = !!GOO_PARTNER_UA (+ startup warning); binary ws frames -> error bad_message.
Carry to T12: refused too_many_attempts human text; close 4003 -> do not auto-reconnect (two tabs would steal the session from each other forever); reconnect only on connect().
Task 8 rulings pre-written: .superpowers/sdd/2026-12-24-goo-backend-accounts/task-8-rulings.md (R45: verifyPassword accepts only scrypt$16384$8$1 and never throws; verifyTotp exact 6 digits, ±1 step, constant-time, never throws; otpauth label encodeURIComponent; CLI username /^[A-Za-z0-9._@-]{1,64}$/, DATA_DIR default ./data + mkdir, exit codes, URI printed once; CLI tests via spawnSync with temp DATA_DIR) — cost: trivial.
Task 9 rulings pre-written: .superpowers/sdd/2026-12-24-goo-backend-accounts/task-9-rulings.md. Key decisions (R46): Origin check on every non-GET incl. login/logout; login counts every attempt (5/15 min/IP), generic 401 bad_login + login_fail audit, 429 writes no audit; sessions by sha256 hex, expired -> 401 + row deleted; strict validation (400 codes), unknown user 404 before writes; snake_case rows + device + flags; validValue exported and reused for per-user limits; admin Goo ID change disarms the user's watches (why admin) since they poll the old ID; audit never contains codes or secrets; UA mask = first min(12, len/2) chars + '…' (never a whole short UA); repo additions allowed: events flags query, devices helper, listUserCodes — cost: T9/T11 rework if wrong.
Task 6: implementer DONE_WITH_CONCERNS bc418e2 (29/29 focused, 273/273 full; mutation-checked). Concerns triaged (handling-reports):
- R47: a watch created while the user has no deliver attached starts the grace timer — rulings' intent (a disconnected user's watches end after graceSeconds); prevents a 30-min orphan poll when the phone drops mid-arm — cost: none (T7 always attaches before arm; T9 uses a fake hub).
- R48: a failed arm on Goo (fatal, or still net after 3 tries) logs ONE goo_error {error} — brief "goo_error on a fatal result"; admin visibility — cost: none.
- R49: a poll that started before a watch joined has no effect on that watch at all (no fire, no error push, no fatal end) — ordering guard intent; a persisting fatal ends it on the next tick — cost: none.
- R50: a rejected fetchSource is treated as {error:'go_unreachable'} on EVERY hub path (poll, arm baseline, peek), so hub.arm/peek never reject because of a fetch and the in-flight arm entry is always cleaned — implementer had poll-only; inconsistency would leak an `arming` entry and hand T7 a rejected promise — cost: none. Fix dispatched BEFORE review (correctness concern).
- Accepted as-is: kill-switch refusal fatal:false; stopAll also resets the internal kill flag (settings.killSwitch stays authoritative in arm()).
- Carry to T7 (added to task-7-rulings.md): maxWatches check counts the session's in-flight arm sources too (race: two concurrent arms on different sources); onMessage handlers wrapped -> error {reason:'server_error'}, never a rejected promise.
Task 6: pre-review fix dispatched (resume implementer ae60ac11cccfdd1d7) for R50
Task 6: pre-review fix done 11653e5 (31/31 focused, 275/275 full). Post-implementation rulings R47-R50 appended to task-6-rulings.md for reviewers.
Task 6: cycle 1 review dispatched (opus, agent a4a5110b019185c51, package review-fc25597..11653e5.diff)
Task 6: cycle 1 review (opus) = Needs fixes. Spec ✅. Important: (1) push/log/getSettings unguarded on timer-driven paths -> a throw kills the process (unhandled rejection) or leaves a dead poller; (2) PLAN-MANDATED: an unrecognised non-fatal Goo error at arm baseline arms with sig '' -> first good poll fires the old search (GoWatcher has the same gap). Minor: harness Promise.race hides tick throws; tests for R49 non-fatal clause and fire-vs-disarm with two subscribers.
Task 6: ⚠️ resolved: detach-only-for-owner = T7 brief/rulings; stored kill switch -> T9 brief calls hub.setKillSwitch, boot has no watches and arm() checks settings; count() in-flight -> T7 ruling; invalid Goo ID -> repo enforces GO_ID_RE on write + T7 refuses missing ID. REAL GAP: in-flight arm cancelled by disarm-all/kill switch pushes nothing -> phone stuck at "Reading what's there now…" -> R51.
- R51 (amends my T6 supersession ruling): when disarm(userId, why) without watchId, or setKillSwitch(true), cancels an in-flight arm, the hub pushes the why's state for it (user -> state idle; others -> state error with the why text), no watchId, no disarm event; arm() still resolves {ok:false, error:'Disarmed', fatal:false}; a newer arm superseding an older one pushes nothing extra; disarm is a no-op only with no watches AND no in-flight arms — mirrors GoWatcher (disarm while arming -> idle) — cost: none.
Task 6: Important (2) is plan-mandated and deviates from "as GoWatcher.arm" -> NOT clearly in-plan -> asking the user (recommend: any non-fatal error at baseline = retry up to 3, then "<error>. Not armed." + one goo_error).
Task 6: cycle 1 fix round 1 dispatched (resume implementer ae60ac11cccfdd1d7): Important 1 guards, R51, harness, 2 tests. Important 2 waits for the user.
Task 6: USER DECISION (2026-12-25): fix the arm-baseline stale-fire gap ("Fix: retry, then refuse") — any non-fatal error at the baseline (net OR unrecognised) retries up to 3 tries, then refuses "<error>. Not armed." + one goo_error; "No last query" (error '') is not an error. Deviates from GoWatcher parity (GoWatcher is deleted in T13).
Task 6: cycle 1 fix round 1 done 25df313 (38/38 focused, 282/282 full). Implementer notes accepted: idle push keeps detail '' like other idle pushes; join adds the watch before scheduling (defensive); settings.js import pulls node:sqlite (allowed warning).
Task 6: fix round 1 extended with the user-decision fix (same round; one scoped re-review will cover 11653e5..HEAD)
Task 6: user-decision fix done 906ba2a (40/40 focused, 284/284 full). Scoped re-review dispatched (sonnet, agent ab9aa4c0c6fb354f6) on 11653e5..906ba2a covering Important 1+2, R51, 2 minors.
Task 6: fix round 1/5 (5 addressed, 0 open — guards+settings fallback+tick finally, baseline retry/refuse (user decision), R51 cancelled-arm pushes, harness error capture, 2 tests; commits 11653e5..906ba2a). Re-review new Minor: disarm-all/kill switch with an in-flight arm on one source AND a live watch on another pushes the state twice (one without watchId) -> clear in-plan -> fix round 2 (push the cancelled-arm state only for users who got no per-watch push in that call).
Task 6: cycle 1 fix round 2 dispatched (resume implementer)
Task 6: fix round 2/5 (1 addressed, 0 open — one push per user per disarm/kill-switch call; commits 906ba2a..b37edbf). Re-review clean. Cycle 1 CLEAN. R51 + user decision appended to task-6-rulings.md.
Task 6: cycle 2 dispatched (opus, independent) on fc25597..b37edbf
Task 6: cycle 2 review (opus) = Needs fixes. Spec ✅. Important (plan-mandated by MY replacement ruling): the old same-source watch keeps polling through a re-arm's baseline -> a failed re-arm says "Not armed." while the old watch can still fire, and a search landing mid-baseline can print twice. Minor: tick catch-all silent; subscriber loop lacks p.subs.has(w) re-check; unknown why -> detail undefined; fake setTimer accepts NaN/negative; no test for replacement across gooIds.
- R52 (amends my "Replacement" ruling): the user's existing watch on the same source is removed silently at ARM START (right after the pause check, before the 'arming' push) — matches the plan's reference GoWatcher.arm (disarm(true) first) and makes "Not armed." true; removes the double-print window — clear in-plan (plan: arm "as GoWatcher.arm") — cost: a search landing during the ~1 s baseline counts as old (same as GoWatcher today).
- Minor rulings: tick catch reports console.error('watch hub: poll failed', name, message) (metadata only); loop re-checks p.subs.has(w); unknown why -> TypeError before any change (programming error; fixed whys from T7/T9/timers); fake setTimer asserts finite ms >= 0; replacement-across-gooIds test.
Task 6: ⚠️ resolved: detach-only-owner + one session/device per user (T7 + partial unique index); Goo ID validated on write + T7 refuses missing; settings bounds = T3 R19/R27/R29; admin kill switch -> T9 brief; maxWatches in-flight -> T7 ruling; welcome+attach same synchronous block -> T7 ruling.
Task 6: cycle 2 fix round 1 dispatched (resume implementer)
Task 6: cycle 2 fix round 1 done d76fbb5 (49/49 focused, 293/293 full). Side effects noted (tested): disarm during a re-arm's baseline -> one idle without watchId, no disarm event (old watch already removed silently); a sole-subscriber old poller stops and the new watch starts a fresh one. Scoped re-review dispatched (sonnet, agent ac4303cff40febd94).
Task 6: cycle 2 fix round 1/5 (6 addressed, 0 open — R52 replace at arm start, poll-failure report, subs re-check, unknown why TypeError, harness delay check, cross-gooId test; commits b37edbf..d76fbb5). Scoped re-review clean. Cycle 2 CLEAN.
Task 6: controller ran npm test -> 293/293 pass (allowed warnings only)
Task 6: complete (commits fc25597..d76fbb5, review clean x2; user decision: baseline errors retry+refuse; rulings R47-R52)
Task 7: dispatched (BASE d76fbb5, implementer opus, agent a11ad083452462219)
USER INPUT (2026-12-25) for T10 client IP: user supplied research (via Gemini; asked me to verify): Render = Cloudflare -> Render LB -> app; XFF "<client>, <cf-edge>, <render-internal>"; True-Client-IP and CF-Connecting-IP carry the client IP; never trust leftmost XFF; verify with a spoofed-header request after deploy. Web access is blocked here, so I could not check Render's docs; the example's 162.158.x.x is in Cloudflare's range (consistent).
- R57 (T10): clientIp = when env TRUST_PROXY === '1' (set in render.yaml): first valid IP (net.isIP) among CF-Connecting-IP, then True-Client-IP; else the socket address (strip ::ffff:). X-Forwarded-For is never used. CF-Connecting-IP first because Cloudflare always overwrites it at the edge, while True-Client-IP is only set when the zone enables it (could pass through spoofed otherwise) — cost: if Render ever drops both headers, limits key on the proxy address (T14 check catches it).
- Carry to T14: spoof check — curl POST /admin/api/login with Origin=PUBLIC_ORIGIN and fake CF-Connecting-IP/True-Client-IP/X-Forwarded-For 1.2.3.4 -> the login_fail audit row must show the user's real IP, not 1.2.3.4; also phone events show the real phone IP.
Task 7: implementer DONE_WITH_CONCERNS 8b18fae (44/44 focused, 327/327 full). Triage:
- R53: in-flight arms tracked as a per-source count (multiset), not a Set — a superseded same-source arm finishing first must not drop the source — accept.
- replaced() is a no-op once closed (like kick) — accept.
- R54: arm checks the kill switch in the session BEFORE maxWatches/armsPerHour (state error 'Goo is paused by PeriPrint right now', no limiter hit) — consistency with R42 peek — pre-review fix.
- R55: an unexpected exception while handling activate/auth -> error {reason:'server_error'} then close(1011) (client reconnects; the nonce is spent so the socket is useless); post-auth handlers keep the socket open — pre-review fix. Carry to T12: 1011 -> normal reconnect with backoff.
- R56: peekResult error '' -> null (r.error || null); disarm watchId null = absent (disarm all) — pre-review fix.
Task 7: pre-review fix dispatched (resume implementer a11ad083452462219)
Task 7: pre-review fix done 464fb61 (35/35 session, 330/330 full). Notes: a DB failure right after a committed activation spends the code without the phone getting its deviceId -> admin issues a new code (note for T12/DEPLOY admin notes); nonce clearing is now defense in depth (reuse impossible by construction: failed auth closes, authed rejects auth).
Task 7: cycle 1 review dispatched (opus) on d76fbb5..464fb61
USER REQUEST (2026-12-25): REMINDER FOR THE END OF THE PORT (T14 stop + final report): verify the Cloudflare client-IP handling on live Render — test from several different real IPs (e.g. phone on cellular, home Wi-Fi, a VPN exit) plus a spoofed-header curl (fake 1.2.3.4 in CF-Connecting-IP / True-Client-IP / X-Forwarded-For), match each against the logs (events/audit ip column), and confirm the server takes the correct header (CF-Connecting-IP). Carry to T10: DEPLOY.md "Backend (Render)" must include this as a post-deploy verification step. Also saved to memory (periprint-client-ip-check).
Task 10 rulings pre-written: .superpowers/sdd/2026-12-24-goo-backend-accounts/task-10-rulings.md. Key decisions (R58): timing overrides for tests; hubLog adds ip from registry; boot syncs hub kill flag; clientIp = R57 (TRUST_PROXY=1 in render.yaml); placeholder admin index.html (T11 replaces); admin security headers + CSP (carry to T11: no inline JS/CSS); body 413 at 64 KB; ws 404/403 on upgrade; silence sweep; stdout lines status/timing only; render.yaml keeps plan starter, region unset, autoDeploy FALSE (spec: deploy only when Live shows no watches; restart drops in-memory watches) — tell user at T14; .gitignore /data/; DEPLOY.md Backend section incl. the user-requested client-IP verification step; grep for gateway references after deletion — cost: config only.
Task 7: cycle 1 review (opus) = Needs fixes. Spec ✅. Important (both mandated by MY rulings): (1) per-session in-flight arm tracking -> maxWatches bypass across a session replacement + spurious maxWatches refusals right after a cancel (session decrements only when hub.arm resolves); (2) every over-limit refusal writes a limit_hit row (and every taken setGooId a goo_id_taken row), unthrottled. Minor: coercion duplicated session/hub; guard test gaps (activate refusal counting, blocked auth with bad sig/unknown device, 4002 after not_authenticated).
Task 7: ⚠️ REAL GAP: after a successful activate the session enters the authenticated state without checking status, so a suspended user's unused code yields a live session that can arm (T4 design: "suspended user may activate; authenticate then reports suspended") -> R60. ⚠️ text frames as strings -> T10 rulings (data.toString('utf8')) — resolved.
- R59 (amends R6/R53): maxWatches counts distinct sources among hub.watches(userId) AND the hub's own in-flight arms via a new hub.arming(userId) -> [sources] (from the hub's arming map: registered before the first await, updated synchronously on supersede/disarm/kill switch; the hub releases its entry in a finally if still its generation); the session's armsInFlight is removed — clear fix for the spec's concurrent-watch limit; small T6 interface addition — cost: none.
- R60: after a successful activate, if the user's status is not 'active', send refused {reason: status, detail: status_reason ?? ''} and close 4401 without entering the authenticated state; counts as a failure for the per-IP guard — mirrors authenticate (T4 design) — cost: none.
- Minor rulings: export one coercion pair from src/integrations/goSources.js (e.g. sourceKey(key), fieldKey(source, field)) used by hub and session; add the 3 guard tests.
- Important (2) changes the plan's "log limit_hit on every refusal" -> NOT clearly in-plan -> asking the user (recommend: one limit_hit / goo_id_taken row per user per limit per 15 min + a per-socket inbound cap in T10).
Task 7: cycle 1 fix round 1 dispatched (resume implementer a11ad083452462219) with R59, R60 and minors; Important (2) waits for the user.
Task 7: USER DECISION (2026-12-25): "Throttle logs + cap messages" — refusals are still sent every time, but at most one limit_hit row per user per limit (which) per 15 min and one goo_id_taken row per user per 15 min; a connection sending more than 60 messages in 60 s is closed (phone reconnects).
- R61: implemented in the session (testable with the fake clock): per-session sliding window over ALL frames incl. ping and pre-auth; the 61st within 60 s -> error {reason:'rate_limited'} then close(1008); one limit_hit {which:'messages'} per user (or per IP before auth) per 15 min; log throttles via limiter.hit('limit-logged:<userId>:<which>', 1, 900000) and limiter.hit('taken-logged:<userId>', 1, 900000). Carry to T12: 1008 -> normal reconnect with backoff.
Task 7: user-decision fix sent to the implementer (same round 1)
Carry to T12 (consolidated): close 4003 -> no auto-reconnect (reconnect only on connect()); 1008/1011/1001 -> normal reconnect with backoff; refused too_many_attempts -> human text "Too many failed sign-in attempts from this network. Try again in a few minutes."; error rate_limited -> reconnect; server_error during auth -> socket closes 1011 -> reconnect; peekResult.error null on success; disarm {} (omit watchId) to disarm all.
Task 7: fix round 1 done 3da2acd (115/115 focused, 342/342 full). Implementer notes: (1) R60 refusal carries no deviceId, so a suspended user who activates spends the code and needs a NEW code after reactivation — known limitation, rare (admin suspends before first activation); note for T11 console/DEPLOY admin notes + tell user at T14; (2) clock-throw path irrelevant (Date.now); (3) goSources.js gained two exports, no PWA behaviour change — v32 bump happens in T13.
Task 7: scoped re-review dispatched (sonnet) on 464fb61..3da2acd
Task 7: fix round 1/5 (5 addressed, 0 open — R59 hub.arming, R61 throttles + message cap, R60 suspended activation refused, shared sourceKey/fieldKey, 3 guard tests; commits 464fb61..3da2acd). Re-review Minor notes: (a) a throwing session clock before auth now gives server_error with the socket open -> fix round 2: ANY unexpected exception before auth -> server_error + close 1011 (generalises R55); (b) R60 refusal has no deviceId -> superseded by the user decision below.
USER DECISION (2026-12-25, user's own proposal): suspending an account must also invalidate the user's unused activation codes, so a code can't be used while suspended. Applied (T9): PATCH users/:id status -> suspended OR revoked revokes all that user's unused codes (revoked_at = now) in the same transaction, audited (codes_revoked_on_suspend with count); reactivation never un-revokes (admin issues a fresh code); POST users/:id/codes refuses with 409 {error:'user_not_active'} while the user is suspended/revoked. T4 unchanged; T7's R60 refusal stays as a safety net. Unlinked codes (user_id null) are unaffected (admin revokes those individually).
Task 7: cycle 1 fix round 2 dispatched (resume implementer) — pre-auth exception -> 1011

## RESUME POINT (2026-12-25) — user paused the run (going offline; will compact and ping)
- In flight at pause: Task 7 cycle 1 fix round 2 (implementer a11ad083452462219, FIX_BASE 3da2acd): any unexpected exception before auth -> server_error + close 1011.
- On resume:
  1. `git log --oneline 3da2acd..HEAD`. If a fix commit exists and the tree is clean: write the round-2 ledger line, then run a scoped re-review (sonnet) of 3da2acd..HEAD for that one finding. If there is no commit, resume the implementer, or re-dispatch with task-7-brief/report/rulings.
  2. Cycle 1 clean -> cycle 2: a fresh independent opus reviewer on d76fbb5..HEAD, with task-7-rulings.md (R53-R61 + user decisions). Fix loop as usual.
  3. Controller runs npm test, then marks Task 7 complete.
  4. Task 8: sonnet implementer with task-8-brief.md + task-8-rulings.md; cycle 1 sonnet, cycle 2 opus.
  5. Then T9 (opus; task-9-rulings.md incl. the suspend-revokes-codes decision), T10 (sonnet; task-10-rulings.md incl. R57 client IP + DEPLOY.md IP-verification step), T11, T12, T13 (carry lists above), final whole-branch review, STOP before T14 with the user list (Render setup/env incl. TRUST_PROXY, create-admin, PRO path check, real-Goo + real-phone tests, lowercase Goo ID check, client-IP verification from several IPs + spoof test, autoDeploy off, old Render service deletion, Worker secrets cleanup, R16/T6 copy texts, suspended-before-activation note).
RESUMED (2026-12-25): user back online. Task 7 round-2 fix was interrupted mid-work (uncommitted test edits in tests/server-session.test.mjs, no commit); implementer a11ad083452462219 resumed via message to finish the round.
Task 7: fix round 2 done ee2d887 (45/45 session, 342/342 full). Scoped re-review dispatched (sonnet) on 3da2acd..ee2d887.
Task 7: fix round 2/5 (1 addressed, 0 open — any pre-auth exception closes 1011; commits 3da2acd..ee2d887). Re-review clean. Cycle 1 CLEAN.
Task 7: cycle 2 dispatched (opus, independent) on d76fbb5..ee2d887
Task 7: cycle 2 review (opus) = Approved, spec ✅, 0 Critical/Important, 1 Minor: limiter.count prunes with the caller's window but the sweep prunes with the key's stored window (latent: a shorter count window would delete hits hit() still counts) -> clear in-plan (R39 "consistent with the existing sweep") -> cycle 2 fix round 1.
Task 7: ⚠️ resolved: R60 orphan path now only a safety net (T9 user decision revokes a suspended user's unused codes + refuses issuing codes while not active; unlinked codes create a new active user); per-IP guard inputs -> T10 R57 (no XFF, socket fallback) + T12 plan (no auto-reconnect on device_revoked/unknown_device/revoked; suspended only on connect()) — ADD to T12 carry: too_many_attempts also only on connect(); T10 must call session.open() synchronously in the connection handler, pass text frames as strings, and wrap ws.close in try/catch (auth-timer calls close from a timer) — added to task-10-rulings.md; goSources.js change -> v32 bump in T13.
Task 7: cycle 2 fix round 1 dispatched (resume implementer)
Carry to T12 (addition): refused too_many_attempts -> like suspended: no auto-reconnect, retry only on connect().
Task 7: cycle 2 fix round 1 done 5edb8b8 (59/59 focused, 344/344 full). Scoped re-review dispatched (sonnet) on ee2d887..5edb8b8.
Task 7: fix round 1/5 of cycle 2 (1 addressed, 0 open — limiter.count prunes with the key's stored window; commits ee2d887..5edb8b8). Re-review clean. Cycle 2 CLEAN.
Task 7: complete (commits d76fbb5..5edb8b8, review clean x2; controller npm test 344/344, only allowed warnings)
Task 8: BASE 5edb8b8; implementer dispatched (sonnet) with task-8-brief.md + task-8-rulings.md + global-constraints.md; report task-8-report.md
Task 8: implementer agent aac15e7189ca9c99c (resume for fix rounds 1-3)
Task 8: implementer DONE affd790 (11/11 focused, 355/355 full). Cycle 1 review dispatched (sonnet) on 5edb8b8..affd790.
Task 8: cycle 1 review (sonnet) = Approved, spec ✅, 0 Critical/Important, 3 Minor (all clear in-plan vs task-8-rulings): (a) base32 toUpperCase maps non-ASCII (ß->SS, ı->I) into the alphabet — ruling "any other character fails"; (b) verifyTotp step -1 at timeMs<30000 throws -> catch returns false even if step 0 matches — ruling "accepts -1,0,+1"; (c) CLI failure tests assert only exit status (add stderr messages + no DB created). -> cycle 1 fix round 1 (resume implementer).
Task 8: fix round 1 done c8daa4f (13/13 focused, 357/357 full). Scoped re-review dispatched (sonnet) on affd790..c8daa4f.
Task 8: fix round 1/5 (3 addressed, 0 open — base32 rejects non-ASCII, verifyTotp skips negative steps, CLI failure tests assert stderr + no DB; commits affd790..c8daa4f). Re-review clean. Cycle 1 CLEAN.
Task 8: cycle 2 dispatched (opus, independent) on 5edb8b8..c8daa4f
- R62 (T9): PUT users/:id/goo-id with a changed value ALWAYS calls hub.disarm(id,'admin') (was "if the user has watches") — an arm still reading its baseline would otherwise finish polling the old Goo ID; disarm without watchId cancels in-flight arms and pushes nothing when there was nothing — cost: none. (task-9-rulings.md amended; verified the T9 rulings against T2-T8 code at c8daa4f: kick(reason,detail)->refused+4401, registry.get(userId), DISARM_TEXT has admin/suspended, updateUser keys name/email/status/statusReason/notes/limits, adminSetGooId ok|invalid|taken, createCodes/listCodes/getCode/revokeCode, queryEvents, gooCallsSince(minute), updateSettings {ok,error|settings}, validValue internal (T9 exports), flag event types code_reuse/goo_id_taken(detail.otherUserId)/auth_fail/limit_hit.)
Task 8: cycle 2 review (opus) = Approved, spec ✅, 0 Critical/Important, 6 Minor + ⚠️. Triage:
  - Clear in-plan -> cycle 2 fix round 1: (1) CLI success test must check the stored admin (verifyPassword vs row.password_hash, row.totp_secret == printed secret) + refusal prints no otpauth; (3) remove unreachable idx<0 branch; (5) base32 rejects lengths 1/3/6 mod 8 (RFC 4648 never produces them; 'A' = empty HMAC key); (6) spawnSync timeout, constants at top, group totp tests, test unset ADMIN_PASSWORD + ./data default.
  - (4) trim() broader than "trimming spaces" -> Ruling R63: "trimming spaces" means String.prototype.trim() (surrounding whitespace, e.g. a pasted trailing newline); code stands — cost: none.
  - (2) scryptSync blocks the event loop (plan-mandated sync interface) -> NOT clear in-plan (async changes the brief's verifyPassword -> boolean) -> ASK USER.
  - ⚠️ DATA_DIR parity: T10 rulings already use DATA_DIR || './data' + periprint.db (same as cli.js) -> resolved; R66 adds a keep-in-sync note + DEPLOY.md "database is locked -> rerun" line.
  - ⚠️ T9 obligations: limiter before verifyPassword -> R65 makes it explicit in task-9-rulings; body cap -> already T10 (64 KiB -> 413); TOTP replay (RFC 6238 §5.2 "MUST NOT accept the second attempt of the same OTP") -> not in spec/plan text -> ASK USER together with scrypt.
  - ⚠️ test evidence counts-only -> fix report must paste raw summary + warning lines.
Task 8: cycle 2 fix round 1 dispatched (resume implementer) — clear minors; scrypt-async + TOTP-replay questions going to the user.
Task 8: USER DECISION (2026-12-25): TOTP reuse -> "Leave as is" (no replay protection; a code stays valid ~90 s).
Task 8: USER QUESTION instead of scrypt answer: "Can we keep the admin panel connection via my gmail instead to simplify? instead of handling its entire auth etc? then on my phone to use the app, I'll just use the app just like any other.." -> asking to confirm: switch admin sign-in to Google (OIDC, only ADMIN_EMAIL) vs keep password+TOTP (async or sync).
Task 8: cycle 2 fix round 1 done fb9910f (16/16 focused, 360/360 full). Scoped re-review HELD until the Google-sign-in decision (if switching, T8's code is superseded).
USER DECISION (2026-12-25): admin console signs in with GOOGLE (OIDC), limited to ADMIN_EMAIL — replaces password + TOTP + create-admin CLI ("Switch to Google sign-in (Recommended)"; user: "Can we keep the admin panel connection via my gmail instead to simplify? ... on my phone ... I'll just use the app just like any other"). The owner uses the phone app as a normal user (activation code from the console).
  - Spec + plan amended and committed: b097e4f (Task 8 rewritten as server/admin/google.js + delete password.js/totp.js/cli.js/tests/server-admin-auth.test.mjs + drop admin table/getAdmin/createAdmin; T9 oauth/start + oauth/callback routes; T10 env GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET/ADMIN_EMAIL; T11 #login = Google link + ?login=<reason>; T14 Google Cloud setup).
  - Task 8 (password/TOTP/CLI, commits affd790, c8daa4f, fb9910f): SUPERSEDED. Held scoped re-review cancelled. R63, the base32-length rule, R45 and R25 are obsolete. The scrypt question is moot. The TOTP-reuse decision is moot.
  - Revised Task 8: fresh implementer (opus, security-sensitive), cycle 1 opus, cycle 2 opus. BASE = b097e4f.
  - T14 list: "create-admin in the Render shell" -> Google Cloud OAuth client (consent screen External, scopes openid+email, test user = owner Gmail or publish; Web client; redirect https://<service>.onrender.com/admin/api/oauth/callback) + Render env GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET/ADMIN_EMAIL; verify another Google account is refused.
Task 8 (revised, Google): BASE b097e4f; implementer dispatched (opus) agent a465a7bf6fe4d9e81 (resume for fix rounds 1-3); report task-8-report.md
Rulings updated for Google sign-in (2026-12-25):
  - task-8-rulings.md rewritten (old file kept as task-8-rulings-superseded-password-totp.md; old report as task-8-report-superseded-password-totp.md).
  - task-9-rulings.md: createAdminApi gains `google`. "Origin and session" is rewritten: oauth/start (302 to Google + pp_oauth Lax cookie, Path=/admin/api/oauth, 10 min) and oauth/callback (clears pp_oauth; ?error -> cancelled; finish -> session + pp_admin Strict, or /admin/?login=not_admin|failed|not_configured), with audit login/login_fail carrying the Google email. R65 revised: limiter oauth:<ip> 10 per 15 min runs first, and a refusal goes to /admin/?login=too_many_attempts with no audit. set-cookie may be an array. Tests updated.
  - task-10-rulings.md: createGoogleAuth wiring (redirectUri = PUBLIC_ORIGIN + /admin/api/oauth/callback, or '' when unset), a not-configured warning, set-cookie arrays via writeHead, render.yaml Google env, DEPLOY.md Google Cloud setup replacing create-admin, and the client-IP spoof test now uses GET /admin/api/oauth/callback?error=ip_check (writes an audit row). R66 removed.
  - global-constraints.md: Google sign-in + GOOGLE_CLIENT_SECRET server-only + no Google in tests.
  - memory periprint-client-ip-check updated (spoof request = oauth/callback?error=ip_check; admin limit 10 per 15 min).
  - T11 rulings still to write: #login = "Sign in with Google" link to /admin/api/oauth/start + messages for ?login=not_admin|failed|cancelled|too_many_attempts|not_configured.
Task 8 (Google): implementer DONE f6fffa4 (25 new tests, 369/369 full; 20 mutants caught). Judgment calls: server_error reason for internal errors; strict base64url payload; config values trimmed only for configured/email compare (T10 may trim env); removal grep substring matches kept *AdminSession. Cycle 1 review dispatched (opus) on b097e4f..f6fffa4.
  - T10 ruling added: trim GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET/ADMIN_EMAIL/PUBLIC_ORIGIN when reading env (from T8 implementer's note 3).
Task 8 (Google): cycle 1 review (opus) = Approved, spec ✅, 0 Critical/Important, 3 Minor (all clear in-plan): (1) configured trims but values used raw -> trim once at construction; (2) body-read failure after headers -> google_bad_response, should be google_unreachable (only malformed JSON is bad_response); (3) error body not cancelled on !res.ok -> res.body?.cancel() best-effort. -> cycle 1 fix round 1 (resume implementer).
  ⚠️ resolved: (a) T9 reason mapping — task-9-rulings already map everything except not_admin/not_configured to failed (audit keeps the raw reason incl. server_error); (b) one instance per process — T10 builds google once in startServer; restart mid-sign-in = sign in again (acceptable); (c) env trimming — now inside the module (fix 1); T10 ruling simplified to pass values as read.
Task 8 (Google): fix round 1 done e41aae6 (28/28 focused, 372/372 full). Side effect: fetch resolving null -> google_unreachable (was server_error). Scoped re-review dispatched (sonnet) on f6fffa4..e41aae6.
Task 8 (Google): fix round 1/5 (3 addressed, 0 open — config trimmed once, body-read failure -> unreachable, error body cancelled; commits f6fffa4..e41aae6). Re-review clean (null-response -> google_unreachable judged correct). Cycle 1 CLEAN.
Task 8: minor (deferred, info only): re-reviewer notes "not worth acting on": the fetch/read catch also spans the !res.ok branch (harmless, cancel guarded); res.text() has no size cap (Google token endpoint, same as before).
Task 8 (Google): cycle 2 dispatched (opus, independent) on b097e4f..e41aae6
Task 8 (Google): cycle 2 review (opus) = Approved, spec ✅, 0 Critical/Important, 2 Minor + 2 ⚠️.
  - Minor 1: Unicode toLowerCase over-match (U+212A KELVIN SIGN -> 'k') in the email check, which is the console's only authorization check and fails open. Ruling-mandated (my step 7). -> Ruling R67: ASCII-only case folding; the token email is compared exactly as received (no trim) against the trimmed ADMIN_EMAIL. Clear and in-plan: "compared case-insensitively" still holds — cost: none.
  - Minor 2: an invalid timeoutMs makes AbortSignal.timeout throw inside the network try, which reads as google_unreachable -> validate at construction (positive safe integer, else TypeError).
  - ⚠️ server_error reason not in the brief -> add it explicitly to the T9 rulings' reason list (already maps to failed).
  - ⚠️ raw token email returned -> T9 puts no email in the URL or page (fixed messages); the audit stores it raw; T11 must render audit/event fields with textContent only (add to T11 rulings).
  -> cycle 2 fix round 1 (resume implementer).
- R68 (T9/T11): user `flags` are 7-day COUNTS {codeReuse, gooIdTaken, authFail, limitHit} (were booleans in R8). The plan's T11 shows "auth_fail count, limit_hit count" and the spec says "flags (code reuse, auth failures, limit hits)"; counts satisfy both (a count above 0 is a flag) — cost: none (T9 not built). task-9-rulings amended.
Task 11 rulings pre-written (2026-12-25): task-11-rulings.md — CSP-safe (no inline JS/CSS, textContent only for API data), Google #login link + ?login messages + replaceState, page-by-page contents, R68 flag counts, local manual check by seeding an admin_sessions row + document.cookie (Google sign-in itself checked at T14). Preflight row 'T11 manual check needs an authenticator' is obsolete.
USER (2026-12-25): "after you finish the second fix round, pause as I have no battery left. ill resume when im back home" -> finish Task 8 cycle 2 fix round (fix + scoped re-review + controller npm test + completion line), then STOP; do NOT dispatch Task 9 until the user pings.
Task 8 (Google): cycle 2 fix round 1 implementer DONE_WITH_CONCERNS 662aad0 (30/30 focused, 374/374 full). Concern: timeoutMs >= 2^31 passes the 'positive safe integer' check but Node clamps it to 1 ms (TimeoutOverflowWarning) or throws inside finish (>= 2^32). Ruling amended: 1..2**31-1 (same MAX_TIMER_MS as settings.js) — correctness, so it's addressed in the same round before the re-review.
Task 8 (Google): timeoutMs cap done 1a9be1f (30/30 focused, 374/374 full). Scoped re-review dispatched (sonnet) on e41aae6..1a9be1f.
Task 8 (Google): cycle 2 fix round 1/5 (2 addressed + concern, 0 open — R67 ASCII-only email fold with no trim on the token email; timeoutMs 1..2**31-1 validated at construction; commits e41aae6..1a9be1f). Re-review clean. Cycle 2 CLEAN.
Task 8: complete (commits b097e4f..1a9be1f [docs b097e4f + f6fffa4, e41aae6, 662aad0, 1a9be1f], review clean x2; controller npm test 374/374, only allowed warnings). Superseded password/TOTP commits affd790, c8daa4f, fb9910f remain in history; their files are deleted.

## RESUME POINT (2026-12-25) — user paused the run (no battery; will resume from home)
- State: Tasks 1-8 complete. HEAD 1a9be1f on amirb401/PeriPrint, tree clean, npm test 374/374. Nothing pushed.
- On resume:
  1. `git log --oneline -3` should show 1a9be1f at the top. Tree clean.
  2. Task 9: opus implementer, BASE 1a9be1f. Inputs: task-9-brief.md (re-extracted, Google), task-9-rulings.md (R62 always disarm on a Goo ID change; R65 oauth limiter first; R68 flag counts; the Google "Origin and session" section; the suspend-revokes-codes user decision; finish reason list incl. server_error), global-constraints.md. The dispatch must list the verified interfaces:
     - session and hub: kick(reason,detail) -> refused + close 4401; registry.get(userId) / all() -> [{userId,deviceId,session}]; hub.disarm(userId, why∈{user,grace,max_time,admin,kill_switch,suspended}, watchId?) — without a watchId it also cancels in-flight arms and pushes nothing when there was nothing; hub.live(); hub.setKillSwitch(on).
     - users: updateUser keys name/email/status/statusReason/notes/limits; adminSetGooId ok|invalid|taken and throws 'unknown user'.
     - codes: createCodes; getCode and revokeCode normalise; listCodes {rows,total}.
     - events: addEvent detail is an object (stored as JSON); queryEvents; gooCallsSince(minute).
     - settings: updateSettings {ok,error|settings}; validValue is internal and T9 exports it.
     - limiter.hit(key,max,windowMs) -> true = allowed.
     - tx(db,fn) is re-entrant. The makeKey() helper is in tests/server-auth.test.mjs.
     - google: {configured, start()->{state,url}, finish()->Promise<{ok,email}|{ok:false,reason,email?}>}.
     - Cycle 1 opus, cycle 2 opus, re-reviews sonnet.
  3. T10 (sonnet; task-10-rulings incl. Google wiring, PUBLIC_ORIGIN normalised once, set-cookie arrays via writeHead, DEPLOY.md Google Cloud setup, client-IP check via GET /admin/api/oauth/callback?error=ip_check). T11 (sonnet; task-11-rulings). T12 (opus; T12 carry list). T13 (opus; v32 + Worker cleanup).
  4. Then the final whole-branch review (references/final-review.md; most capable model), with the deferred-minors list.
  5. STOP before T14 with the user list:
     - Render Blueprint: paid starter, region chosen at creation, 1 GB disk.
     - Env: GOO_PARTNER_UA, ALLOWED_ORIGINS, PUBLIC_ORIGIN, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, ADMIN_EMAIL (TRUST_PROXY=1 preset).
     - Google Cloud OAuth client: consent screen External, scopes openid+email, test user = owner Gmail or publish; Web client; redirect <PUBLIC_ORIGIN>/admin/api/oauth/callback.
     - autoDeploy off: deploy only when Live shows no watches.
     - Read-only PRO path check.
     - Real-Goo + real-phone tests (R21).
     - Lowercase Goo ID check.
     - Client-IP verification: several real IPs + the spoof test. The audit IP must match and never show 1.2.3.4.
     - Delete the old smartprint-gointegration service (R13).
     - Worker secrets cleanup.
     - R16/T6 copy texts.
     - Owner uses the phone app as a normal user, with a code issued from the console.
RESUMED (2026-12-25): user: "continue to task 9" (about 25% battery; may pause again). Task 9 dispatch next, BASE 1a9be1f.
Task 9: BASE 1a9be1f; implementer dispatched (opus) agent a01ca948310f55169 (resume for fix rounds 1-3); report task-9-report.md
Task 9: implementer STOPPED by the controller (2026-12-26). The user is moving to another computer. It had only read code and left no changes (tree clean at 1a9be1f). Re-dispatch Task 9 FRESH from BASE 1a9be1f; there is no report file yet.

## RESUME POINT (2026-12-26) — session moving to another computer
- State: Tasks 1-8 complete; Task 9 not started (an implementer was stopped before it wrote anything). HEAD after the handoff commit = 1a9be1f + one "chore: session handoff" commit (HANDOFF.md + this workspace force-added). Not merged.
- This workspace (.superpowers/sdd/2026-12-24-goo-backend-accounts/, minus review-*.diff) and HANDOFF.md were FORCE-COMMITTED so the session can continue on another machine. Delete both (git rm) before merging to main; final-review.md's "delete this plan's workspace" step covers it.
- On the new machine:
  1. git fetch; git checkout amirb401/PeriPrint; git pull.
  2. cd server && npm ci; cd ..; npm test -> 374/374.
  3. git config core.hooksPath .githooks.
  4. Invoke superpowers:subagent-driven-development with the plan path. It finds this ledger, reads references/resuming.md and resumes here.
  5. Continue with the steps of the 2026-12-25 RESUME POINT above, from step 2 (Task 9). Its verified interface list still holds at 1a9be1f.
