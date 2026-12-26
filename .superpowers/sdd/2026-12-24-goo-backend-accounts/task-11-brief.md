### Task 11: Admin console UI

**Files:**
- Create: `server/admin/public/index.html`, `admin.js`, `admin.css`
- Test: manual (below). The API behind it is covered by Task 9.

**Interfaces:**
- Consumes: the Task 9 routes only.
- Produces:
  - Pages (hash routes): `#login`, `#users`, `#user/<id>`, `#codes`, `#live`, `#logs`, `#settings`, `#audit`. Spec "Admin console" lists each page's contents.
  - `#login` shows a "Sign in with Google" link to `/admin/api/oauth/start`. When the page was opened with `?login=<reason>` (`not_admin`, `failed`, `cancelled`, `too_many_attempts`, `not_configured`), it also shows a message for that reason.
  - Layout:
    - Mobile-first, works at 360 px width. Nav collapses to a top bar.
    - Calm style matching the PWA (system font, the same dark palette as `styles.css`).
    - Flags shown on users: `code_reuse`, `goo_id_taken`, `auth_fail` count, `limit_hit` count, all from the last 7 days.
  - Behaviour:
    - Live refreshes every 5 s and shows a Goo calls/min sparkline (inline SVG) for the last 6 h.
    - Newly generated codes appear in a copyable list.
    - Destructive actions (suspend, revoke, unlock Goo ID, new code for a user, kill switch) ask for confirmation.
    - Any 401 sends you to `#login`.

- [ ] **Step 1: Build the three files.**
- [ ] **Step 2: Manual check.** This needs a Google OAuth client; if none exists yet, do it with the owner at Task 14. Register `http://localhost:10000/admin/api/oauth/callback` as a redirect URI, then run `PUBLIC_ORIGIN=http://localhost:10000 GOO_PARTNER_UA=x GOOGLE_CLIENT_ID=… GOOGLE_CLIENT_SECRET=… ADMIN_EMAIL=… node server/index.js`. Expected:
  - Sign in with Google works, and another Google account is refused.
  - You can generate 3 codes, suspend and reactivate a user created with one of them, change `pollMs` to 1500, and see 500 refused.
  - Audit shows each action.
  - Chrome DevTools at 375 px has no horizontal scroll.
- [ ] **Step 3: Commit** `git commit -m "feat(server): admin console UI"`

---

