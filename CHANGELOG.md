# PeriPrint changelog

Every deploy (push to `main` = production, `npm run deploy:dev` = dev) ships a
**new version** with a section here. The version appears in two places that
must match: `VERSION` in `sw.js` and `APP_VERSION` in `src/ui/platform.js`.
The app logs it at startup (Setup → Diagnostics, first line), so you can see
which build a phone is running.

Release commits start with the version (`v27: …`), so
`git log --oneline --grep "^v27:"` finds one, and `git revert <sha>` undoes it.

Enforced by `scripts/version-check.mjs`, which runs:
- in the tests (`node --test tests/*.test.mjs`): the two versions match and have a section here;
- in `npm run deploy` / `npm run deploy:dev`: the version also differs from the one live on that site;
- in the git pre-push hook when pushing `main`: the version differs from the one already on `main`.
  Enable the hook once per clone: `git config core.hooksPath .githooks`.

## v32 · 2026-12-23
- Pocket Writing: letters with more than one stroke (ה, ק, t, x, the dot of i). A stroke started within 0.5 s of lifting the finger joins the same letter; the tick now comes when the letter is done, 0.5 s after the last lift. A tap for a space must come after that tick (a quicker tap is the letter's dot).
- Pocket Writing "Even" size keeps short letters short (י no longer prints like ו) and tall ones tall (ל rises, ק ן ך drop), placed at the top or bottom of the line the way they were written next to the other letters.

## v31 · 2026-12-21
- The print queue (and a Remote's Sent list) shows a picture of each slip as it prints: cropped to the ink, sideways slips turned to read normally. Good for practising Pocket Writing, Notes or Goo with no printer connected.
- Pocket Writing no longer goes full screen (back to v29 behaviour): Chrome's "swipe to exit full screen" hint can't be turned off by a page, so the status bar and navigation buttons stay visible.

## v30 · 2026-12-21
- Pocket Writing goes full screen, hiding Android's status bar and navigation buttons. If full screen is dropped (Back, an edge-swipe), the next touch on the black screen restores it. Chrome may briefly show its "swipe to exit full screen" hint when it starts.

## v29 · 2026-12-20
- New: **Main menu** setting (Setup → This phone): **Helper** (the Stage as before: type/draw and Send) or **Solo**. Solo keeps the printer bar and queue, drops the input and Send button, and shows one big button per routine: **Notes** opens Notes, **Pocket Writing** opens the black screen, **Goo** arms right away and shows its status (tap again to disarm; shows what printed). Goo not set up yet: the button takes you to its settings.

## v28 · 2026-12-20
- New: **Pocket Writing** routine (Routines → Self-working). A black screen for writing a word blind, phone in a pocket. Hold one finger still 2 s to start, swipe one letter at a time (anywhere on the screen), tap for a space, two-finger tap to remove the last letter, hold 2 s again to stop and print. Hold two fingers 2 s to leave; Back never leaves.
- Each letter is cropped to its own ink and set beside the previous one, **Left to right** or **Right to left** (Hebrew), chosen under Pocket Writing. Letter size: Even (all the same height) or As written. Printed like text: Look → Size sets the letter height, orientation applies, pen width follows the Draw brush.
- Works from a Remote too: the strokes travel over the relay (new content kind `strokes`) and are laid out on the printer phone. Both phones need v28.

## v27 · 2026-12-17
- Handwriting look: letter gaps inside a word are now set by the nearest ink of the two neighbours (min ~0.03 em, max ~0.25 em, varied per letter). Fixes the wide holes beside letters that overhang their advance, e.g. Gveret Levin's ת and ל: in "אלגוריתם" the gaps at ם–ת and ל–א were ~0.55–0.6 em, about 4× the rest. Gaps between words are unchanged.
- Dev site (periprint-dev) starts from the production settings (font Caveat, size 31, scatter 50, tilt 6.5°, tear gap 8 mm, …), applied once per phone over what dev had saved (`src/core/devSeed.js`). Production is untouched.
- The "Go" tab is now **Routines**: "Self-working" (Notes) first, then "Integrations" (Goo). Each routine/integration is a collapsible card, remembered per phone; its settings fold inside it.
- Notes: the toolbar checkbox is now a print light: empty → dot while printing → tick when the slip is done (failed/cancelled goes back to empty).
- Notes: no longer asks for full screen, so Chrome's "drag to exit full screen" banner doesn't cover the new-note button.
- Release guard: every deploy must bump the version and add a changelog entry (`scripts/version-check.mjs`, pre-push hook, deploy scripts).
- Fixed: the version logged at startup (`APP_VERSION`) had fallen behind `sw.js` (showed v25 on the v26 build).

## v26 · 2026-12-17
- New: Notes mode (Go tab → Open Notes). A Samsung Notes look-alike for performing solo; typing "." right after a word prints that word, and the "." is removed so the audience never sees it. The same word won't print twice within 3 s. Back never leaves Notes; long-press ⋮ exits. Theme and home-screen notes in Notes settings.
- New: Setup → Diagnostics → Copy settings (JSON, without the relay pairing).
- Merged the Go gateway work from `main` (Go calls 11q.co through a Render gateway).

## v25 and earlier
Not tracked here; see `git log`.
