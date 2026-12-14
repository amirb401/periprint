// Page layout math for PeriPrint, including paper-path compensation.
// Pure functions: no DOM, no canvas. Node-testable (tests/layout.test.mjs).
// All lengths are in printer dots (PeriPage A6: 8 dots/mm, 384 dots wide).
//
// ─── The paper-path model ────────────────────────────────────────────────────
//
// Side view. Paper comes off the roll, passes the print head, then exits past
// the serrated tear bar. The tear bar sits G dots (`tearGapDots`) DOWNSTREAM of
// the head, so the paper between head and tear bar has already passed the head
// but hasn't left the printer yet.
//
//     roll ──▶──[HEAD]────── G ──────[TEAR BAR]──▶ out (towards the performer)
//               ^ dots burn here      ^ the performer tears here
//
// Timeline of one job, as distances along the paper:
//
//   before the job (previous slip was just torn at the tear bar):
//
//        [HEAD]<──── G of blank paper ────>[TEAR] (fresh torn edge)
//
//   the job prints   lead blank rows | content | trail blank rows
//   then feeds `feedDots` of blank paper, then the performer tears:
//
//   torn edge                                                  tear bar
//   │◀── G ──▶│◀─ lead ─▶│◀──── content ────▶│◀ trail ▶│◀── feed − G ──▶│
//   │ blank   │ blank    │  INK              │ blank   │ blank          │
//   │(left by │ (printed │                   │(printed │ (fed, now past │
//   │ prev job│  rows)   │                   │  rows)  │  the tear bar) │
//   ╰──────── top margin ╯                   ╰──── bottom margin ───────╯
//
//   top margin    = G + lead
//   bottom margin = trail + feed − G        (and the remaining G of blank
//                                            paper becomes the next slip's top)
//
// So to make the TORN SLIP symmetric with visible margin M on each end:
//   lead  = M − G        (needs M ≥ G; if G > M we must grow M to G — the top
//                         can never be smaller than G)
//   trail + feed = M + G (the last ink row must travel ≥ G to clear the bar)
// We put all of the bottom blank into the feed command (trail = 0): feeding is
// cheaper over BLE than sending blank raster rows.
//
// ─── First print after loading paper ─────────────────────────────────────────
// After a roll change the leader in front of the head is whatever length the
// user pulled out, not G, so the very first slip's top margin is unknown (and
// usually longer). Workaround: after loading paper, feed a little and tear once
// (or print the calibration slip) — from then on every slip starts exactly G
// ahead of the head and the model above holds. Nothing in the math can fix the
// first slip because we don't know where the user tore.
//
// ─── Pre-cut / fixed length ──────────────────────────────────────────────────
// With `pageLenPx` set, the torn slip must be exactly that long:
//   top + content + bottom = pageLenPx, top = bottom = (pageLenPx − content)/2.
// If that margin is < G the slip can't be both centred and that long (the top
// is always ≥ G). We then keep the length, put the top at G and give the rest
// to the bottom, and report `centred: false`. Use `maxContentLenPx()` to size
// the content so this doesn't happen.

const clampInt = (v) => Math.max(0, Math.round(Number(v) || 0));

// Fraction (0..0.45) from a padding percentage.
const padFrac = (padPct) => Math.min(0.45, Math.max(0, (Number(padPct) || 0) / 100));

/**
 * Compute the blank rows/feed around a content block so the slip the performer
 * tears off is centred along the paper.
 *
 * @param {object} p
 * @param {number} p.contentLenPx  length of the content canvas (ink, tightly cropped) in dots
 * @param {number} [p.pageLenPx=0] fixed torn-slip length in dots (0 = dynamic)
 * @param {number} [p.padPct=10]   dynamic: margin each end as % of the whole slip
 *                                 (same meaning as the old renderText paddingPct);
 *                                 fixed: minimum margin each end as % of pageLenPx
 * @param {number} [p.tearGapDots=0] head→tear-bar distance G
 * @param {number} [p.feedDots=0]  minimum feed the caller insists on after the job
 *                                 (extra beyond what centring needs is balanced by a
 *                                 longer top margin so the slip stays symmetric)
 * @param {number} [p.minSlipLenPx=0] dynamic only: never make the torn slip shorter than this
 * @returns {{ leadBlankRows:number, trailBlankRows:number, feedDots:number,
 *             topMarginPx:number, bottomMarginPx:number, slipLenPx:number,
 *             printedLenPx:number, centred:boolean }}
 *   printedLenPx = lead + content + trail = height of the raster to send.
 */
export function computePageMargins({
  contentLenPx,
  pageLenPx = 0,
  padPct = 10,
  tearGapDots = 0,
  feedDots = 0,
  minSlipLenPx = 0,
  marginPx = null, // dynamic slips: absolute margin per end (dots); overrides padPct
} = {}) {
  const content = clampInt(contentLenPx);
  const G = clampInt(tearGapDots);
  const minFeed = clampInt(feedDots);
  const page = clampInt(pageLenPx);
  const pad = padFrac(padPct);

  let top, bottom;
  let centred = true;
  if (page > 0) {
    const free = page - content;
    const m = Math.floor(Math.max(0, free) / 2);
    if (m >= G && m + G >= minFeed) {
      top = m;
      bottom = Math.max(0, free) - m; // odd leftover dot goes to the bottom
      centred = bottom - top <= 1;
    } else {
      top = G; // physically the minimum
      bottom = Math.max(0, free - G, minFeed - G);
      centred = Math.abs(bottom - top) <= 1;
    }
  } else {
    // Dynamic: margin is pad% of the whole slip -> content is (1−2pad) of it.
    let m = marginPx != null && marginPx >= 0
      ? Math.round(marginPx)
      : pad > 0 ? Math.round((content * pad) / (1 - 2 * pad)) : 0;
    const minLen = clampInt(minSlipLenPx);
    if (content + 2 * m < minLen) m = Math.ceil((minLen - content) / 2);
    m = Math.max(m, G, minFeed - G); // top can't be < G; honour a forced feed
    top = bottom = m;
  }

  const leadBlankRows = Math.max(0, top - G);
  const trailBlankRows = 0;
  const feed = bottom + G; // ≥ G always: last ink row clears the tear bar
  return {
    leadBlankRows,
    trailBlankRows,
    feedDots: feed,
    topMarginPx: G + leadBlankRows,
    bottomMarginPx: trailBlankRows + feed - G,
    slipLenPx: G + leadBlankRows + content + trailBlankRows + feed - G,
    printedLenPx: leadBlankRows + content + trailBlankRows,
    centred,
  };
}

/**
 * Largest content length (dots) that fits a fixed slip of `pageLenPx` while
 * staying centred: both margins ≥ padPct% of the page and ≥ G.
 */
export function maxContentLenPx({ pageLenPx, padPct = 10, tearGapDots = 0 } = {}) {
  const page = clampInt(pageLenPx);
  const m = Math.max(Math.ceil(page * padFrac(padPct)), clampInt(tearGapDots));
  return Math.max(0, page - 2 * m);
}

/** mm → dots (PeriPage 203 dpi = 8 dots/mm). */
export const mmToDots = (mm, dotsPerMm = 8) => Math.round((Number(mm) || 0) * dotsPerMm);

// Default head→tear-bar gap. Not measured on hardware: a typical value for
// small 57 mm thermal printers with a serrated tear bar is 8–15 mm; 10 mm is the
// middle guess and matches the 10 mm feed the app used to send (which visibly
// cleared the bar). Users should run the calibration slip to measure theirs.
export const DEFAULT_TEAR_GAP_MM = 10;

// Calibration slip geometry (shared by render.js renderCalibration and the UI).
// The slip is a ruler whose labels are distances in mm from the LAST printed
// row. Print it with feed = 0 and tear: rows closer than G to the end never
// pass the tear bar, so the lowest label left on the torn slip ≈ G.
export const CALIBRATION = Object.freeze({ maxMm: 40, feedDots: 0 });
