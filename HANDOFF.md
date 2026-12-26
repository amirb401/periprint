# Handoff Document

**Session Date:** 2026-12-24 to 2026-12-26 (handoff written 2026-12-26)
**Project:** PeriPrint, in the git worktree `C:\Users\amir.blizovsky\orca\workspaces\periprint\PeriPrint`, branch `amirb401/PeriPrint`

> Temporary file. Delete `HANDOFF.md` and the force-committed `.superpowers/sdd/2026-12-24-goo-backend-accounts/` folder before merging to `main`.

## Overview

This session executes `docs/superpowers/plans/2026-12-24-goo-backend-accounts.md` (spec: `docs/superpowers/specs/2026-12-24-goo-backend-accounts-design.md`) using the superpowers **subagent-driven-development** (SDD) skill.

The goal is one Node backend in `server/` that replaces both the Cloudflare Worker's open `/go/*` proxy and the old Render gateway. It provides:
- activation-code accounts with device keys;
- shared server-side Goo pollers that push to phones over WebSocket;
- limits, a kill switch and event logs;
- an admin console (Google sign-in).

**Tasks 1–8 of 14 are done. Task 9 is next.**

## User Goals

The original request, verbatim:

> "Execute the implementation plan at C:\Users\amir.blizovsky\orca\workspaces\periprint\PeriPrint\docs\superpowers\plans\2026-12-24-goo-backend-accounts.md using superpowers:subagent-driven-development. Read the plan and the spec it references first. For each task: one fresh implementer agent, then two independent review cycles. Move to the next task only when both cycles find no issues and every test in the task passes. Any issue a reviewer raises that isn't a clear, in-plan fix must be brought to me before continuing. Never call POST /api/thump/<id>. Task 14 (deploy/cutover) needs me, so stop before it and tell me what you need."

The user added two requests later:
- **End-of-port reminder.** On live Render, verify the client-IP header: test from several real IPs, send one spoofed request, and confirm that the logged IPs are the real ones.
- **Suspended users.** Suspending a user before they activate should invalidate their code. This was generalised: suspending or revoking a user revokes all of their unused codes.

## Tasks Completed ✓

All commits are on `amirb401/PeriPrint`, starting from base `5b19319`. Every task had one fresh implementer and two clean review cycles, and its `npm test` run passed.

| Task | What | Main files | Commits |
|---|---|---|---|
| T1 | Shared Goo source module (PWA + server) | `src/integrations/goSources.js` | 17e2ccd, 211bc24 |
| T2 | SQLite schema and repositories | `server/db.js`, `server/repo/*.js` | 21a7dea … 5ee715d |
| T3 | Settings, effective limits, rate limiter | `server/settings.js`, `server/limits.js` | 0f0cf48, 0d8e0e5, 2605f11 |
| T4 | Activation codes, device-key (ECDSA P-256) auth | `server/auth.js` | 3f4f34b … e65b92f |
| T5 | Goo fetcher (partner UA, challenge retry) | `server/goo.js` | 3ea6e6e, 447fcd4, fc25597 |
| T6 | Watch hub (shared pollers, held delivery, grace, max time, kill switch) | `server/watches.js` | bc418e2 … d76fbb5 |
| T7 | WebSocket session protocol, registry, event log | `server/session.js`, `server/events.js` | 8b18fae … 5edb8b8 |
| T8 | Admin **Google sign-in** (OIDC, code + PKCE) | `server/admin/google.js` | b097e4f (docs), f6fffa4, e41aae6, 662aad0, 1a9be1f |

- **Tests:** `npm test` passes 374/374 at `1a9be1f`. The only warnings are the allowed ones: the `node:sqlite` ExperimentalWarning and the MockTimers ExperimentalWarning from `tests/relay.test.mjs`.
- **T8 history:** a password + TOTP + `create-admin` CLI version was built first (affd790, c8daa4f, fb9910f). The user then chose Google sign-in. Those files and the `admin` DB table are deleted, but the commits remain in history.

## Tasks In Progress 🔄

- **T9 Admin JSON API** (`server/admin/api.js`, `tests/server-admin-api.test.mjs`). An implementer was dispatched, then stopped for this handoff before it wrote anything, so the tree was clean. Re-dispatch it fresh from BASE `1a9be1f`.

## Tasks Pending ⏳

1. **T9:** admin JSON API. Opus implementer, opus for both review cycles, sonnet for scoped re-reviews.
2. **T10:** `server/index.js` (HTTP and WebSocket), `render.yaml`, `.assetsignore`, the DEPLOY.md "Backend (Render)" section, and removal of `gateway/`. Sonnet implementer.
3. **T11:** admin console UI (`server/admin/public/index.html`, `admin.js`, `admin.css`). Sonnet implementer.
4. **T12:** PWA device key and Goo WebSocket client (`src/core/deviceKey.js`, `src/integrations/gooClient.js`). Opus implementer.
5. **T13:** PWA UI (`src/ui/account.js`), Worker `/go/*` cleanup, release **v32**. Opus implementer.
6. **Final whole-branch review** on the most capable model (SDD `references/final-review.md`). It also covers the deferred minor findings recorded in the ledger.
7. **T14 deploy/cutover.** Stop before it and give the user the list below.

## Key Decisions & Context

### User decisions

- **Admin sign-in is Google** (2026-12-25). It accepts only `ADMIN_EMAIL` and uses OIDC authorization code + PKCE with a state cookie. There is no admin password, TOTP or create-admin command.
  - The ID token's signature is not verified, because the token comes straight from Google's token endpoint over TLS (OIDC Core 3.1.3.7).
  - Email comparison folds case for ASCII only (ruling R67). This blocks Unicode lookalikes such as the U+212A Kelvin sign.
- **Goo IDs** are stored lowercase and are unique across users.
- **Node:** `server/package.json` engines is `^22.16.0 || >=24`, because the 23.x line lacks `isTransaction`.
- **Per-IP guard** on failed phone activation and device sign-in (ruling R39). After 20 failures from one IP within 15 minutes, that IP is refused for the rest of the window, and one `limit_hit` event is logged per window.
- **Client IP** comes from `CF-Connecting-IP`, falling back to `True-Client-IP`, and only when `TRUST_PROXY=1`. `X-Forwarded-For` is never used (ruling R57). This rests on research the user brought from Gemini, so verify it on live Render at T14.
- **Errors while reading the arm baseline:** retry up to 3 times, then refuse with "<error>. Not armed." and log one `goo_error`. A stale value can never fire a print.
- **Log spam:** throttled log rows, and a cap of 60 messages per 60 s per connection (close 1008).
- **Suspending or revoking a user** revokes their unused codes. Reactivating does not restore them, and issuing a code to a non-active user returns 409.
- **TOTP reuse:** "leave as is". This no longer applies, since TOTP is gone.

### Controller rulings

Rulings R1–R68 are all in the ledger. Notable ones still ahead:
- **R62:** a Goo ID change always disarms the user.
- **R65:** the oauth routes check the rate limiter (10 per 15 min per IP) before anything else.
- **R68:** user flags are 7-day counts.

### Process rules

- One fresh implementer per task.
- Fix rounds resume that same implementer.
- Cycle 1 is a task reviewer. Cycle 2 is a fresh, independent reviewer on the full task diff.
- Clear, in-plan minor findings get fixed too, because the user wants no open issues.
- Anything that isn't a clear, in-plan fix goes to the user.
- The controller runs `npm test` itself before marking a task complete.

## Files Modified/Created

- `server/`:
  - `package.json` (ws@8, the only dependency)
  - `db.js`, `repo/users.js`, `repo/codes.js`, `repo/devices.js`, `repo/events.js`, `repo/settings.js`, `repo/admin.js` (admin sessions and audit only)
  - `settings.js`, `limits.js`, `auth.js`, `goo.js`, `watches.js`, `session.js`, `events.js`
  - `admin/google.js`
- `src/integrations/goSources.js`: the shared Goo source table. It changed, so the PWA needs the v32 bump in T13.
- `tests/`: `goSources.test.mjs`, `server-repo.test.mjs`, `server-settings.test.mjs`, `server-auth.test.mjs`, `server-goo.test.mjs`, `server-watches.test.mjs`, `server-session.test.mjs`, `server-admin-google.test.mjs`.
- `docs/superpowers/plans/…` and `docs/superpowers/specs/…`: amended for Google sign-in in `b097e4f`.

## Important Context

- **Never push `main`.** It auto-deploys production, and `.githooks/pre-push` checks the version bump. Work only on this feature branch.
- **Never call `POST /api/thump/<id>`.** Manual Goo checks use only `GET https://api.qoogle.co/api/last/99999`. Tests use fake fetch only: no Goo, `api.qoogle.co`, `11q.co` or Google.
- **Secrets stay on the server.** `GOO_PARTNER_UA` and `GOOGLE_CLIENT_SECRET` are never sent to a client or logged. The UA is shown masked only.
- **PWA releases** bump `sw.js` `VERSION` and `src/ui/platform.js` `APP_VERSION` together and add a CHANGELOG entry (`npm run version:check`). This work ships as **v32**.
- **Stash:** never use bare `git stash`, because worktrees share the stash.
- **Web access:** WebSearch and WebFetch were blocked in the old environment.
- **Local memory:** the old computer's Claude memory files don't travel. The IP-check reminder is recorded here and in the ledger.

## Blockers & Issues

- Nothing is blocking.
- Deferred minor findings, for the final review to triage, are in the ledger as `Task N: minor (deferred): …` lines.

## Next Steps

1. Get the branch on the new computer and install:
   ```
   git fetch
   git checkout amirb401/PeriPrint
   git pull
   cd server && npm ci && cd ..
   npm test
   git config core.hooksPath .githooks
   ```
   Expect 374/374 passing.
2. Start Claude Code in the repo and invoke `superpowers:subagent-driven-development` with the plan path. It finds the ledger at `.superpowers/sdd/2026-12-24-goo-backend-accounts/progress.md` and reads `references/resuming.md`. Jump to the latest **RESUME POINT** sections at the end of the ledger.
3. Dispatch Task 9 with `task-9-brief.md`, `task-9-rulings.md` and `global-constraints.md`. The ledger's 2026-12-25 RESUME POINT lists the verified interfaces to include.
4. Continue with T10–T13 (their rulings are pre-written in `task-10-rulings.md` and `task-11-rulings.md`; T12 and T13 carry lists are in the ledger), then the final review.
5. Stop before T14 and give the user the list below.

## Open Questions

- None are pending with the user right now.

## T14: what the owner must do (give this list when stopping)

- **Render:** create the Blueprint service from `render.yaml`, on a paid starter instance, choosing the region at creation, with a 1 GB disk. Keep autoDeploy off and deploy only when the console's Live view shows no watches.
- **Render env:**
  - Set `GOO_PARTNER_UA`.
  - Set `ALLOWED_ORIGINS` (prod and dev Worker origins).
  - Set `PUBLIC_ORIGIN=https://<service>.onrender.com`.
  - Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `ADMIN_EMAIL`.
  - `TRUST_PROXY=1` is already preset.
- **Google Cloud Console (about 5 min):**
  - Create a project.
  - Set up the OAuth consent screen: External, scopes `openid` and `email`, and either add the owner's Gmail as a test user or publish.
  - Create an OAuth client of type Web, with redirect `https://<service>.onrender.com/admin/api/oauth/callback`.
  - Check that another Google account is refused.
- **Read-only PRO path check** from the Render shell (T14 Step 3 in the plan).
- **Real Goo and real phone tests** on iPhone (installed home-screen app) and Android, after `npm run deploy:dev`. The owner uses the phone app as a normal user, with a code issued from the console.
  - Activate, set the Goo ID, arm, search on Goo and print.
  - Turn on airplane mode for 20 s while armed, then search. The value should print after reconnect.
  - Suspend the user mid-arm from the console.
- **Lowercase Goo ID check.**
- **Client-IP verification (user request):**
  - Test from several real networks: cellular, home Wi-Fi and a VPN.
  - Send one spoofed request: `curl 'https://<backend>/admin/api/oauth/callback?error=ip_check' -H 'CF-Connecting-IP: 1.2.3.4' -H 'True-Client-IP: 1.2.3.4' -H 'X-Forwarded-For: 1.2.3.4'`.
  - The audit and events IPs must match the real IPs and never show `1.2.3.4`.
- **Cleanup:**
  - Point the PWA at the backend (`DEFAULT_BACKEND_URL`), deploy dev, then prod.
  - Delete the Worker secrets `GO_GATEWAY_URL` and `GO_GATEWAY_SECRET` (also with `--env dev`).
  - After a few days, delete the old Render service `smartprint-gointegration`.
- **Copy texts:** review the R16 and T6 disarm messages.

## How to Resume

- **Read first:**
  - this file;
  - the end of `.superpowers/sdd/2026-12-24-goo-backend-accounts/progress.md` (the ledger, with all rulings and both RESUME POINTs);
  - `global-constraints.md` in the same folder.
- **Verify first:** HEAD is the "chore: session handoff" commit on top of `1a9be1f`, the tree is clean and `npm test` passes 374/374.
- **Immediate next task:** Task 9 (admin JSON API), a fresh opus implementer from BASE `1a9be1f`.
- **Model plan:**
  - Implementers: sonnet for T10 and T11, opus for T9, T12 and T13.
  - Cycle 1 reviewers: opus for T9, T12 and T13, sonnet for the others.
  - Cycle 2 reviewers: opus.
  - Scoped re-reviews: sonnet.
  - Never use fable.

## Additional Notes

- SDD skill scripts are in the superpowers plugin under `skills/subagent-driven-development/scripts/`:
  - `task-brief PLAN N` extracts a brief;
  - `review-package PLAN BASE HEAD` writes the diff file a reviewer reads.
- Run `sdd-workspace PLAN` once on the new machine to confirm it resolves to this same folder.
- The ledger's first line names the old computer's absolute path (`C:/Users/amir.blizovsky/orca/workspaces/periprint/PeriPrint/…`). If the new computer's checkout lives elsewhere, it is still this plan's ledger. The `plan-path` marker is repo-relative (`docs/superpowers/plans/2026-12-24-goo-backend-accounts.md`) and still matches, so resume from it rather than starting a new ledger.
- The workspace's `.gitignore` (`*`) does not hide these now-tracked files. New briefs, reports and diffs created on the new computer stay ignored, which is intended.
