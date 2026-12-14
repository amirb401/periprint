// node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { computePageMargins, maxContentLenPx, mmToDots, DEFAULT_TEAR_GAP_MM, CALIBRATION } from '../src/core/layout.js';

// Simulate the physical paper path: what the performer actually tears off.
function tornSlip(m, contentLenPx, G) {
  return {
    top: G + m.leadBlankRows,
    bottom: m.trailBlankRows + m.feedDots - G,
    len: G + m.leadBlankRows + contentLenPx + m.trailBlankRows + m.feedDots - G,
  };
}

function checkInvariants(m, content, G) {
  assert.ok(m.leadBlankRows >= 0 && m.trailBlankRows >= 0, 'non-negative rows');
  assert.ok(m.trailBlankRows + m.feedDots >= G, 'last ink row clears the tear bar');
  assert.ok(Number.isInteger(m.leadBlankRows) && Number.isInteger(m.feedDots), 'integers');
  const s = tornSlip(m, content, G);
  assert.equal(m.topMarginPx, s.top);
  assert.equal(m.bottomMarginPx, s.bottom);
  assert.equal(m.slipLenPx, s.len);
  assert.equal(m.printedLenPx, m.leadBlankRows + content + m.trailBlankRows);
  return s;
}

test('dynamic: margins equal on the torn slip and lead compensates for G', () => {
  const G = 80, content = 800;
  const m = computePageMargins({ contentLenPx: content, padPct: 10, tearGapDots: G });
  const s = checkInvariants(m, content, G);
  assert.equal(s.top, s.bottom);
  assert.equal(s.top, 100); // 800*0.1/0.8
  assert.equal(m.leadBlankRows, 20);
  assert.equal(m.feedDots, 180);
  assert.ok(m.centred);
});

test('dynamic: padPct keeps the old renderText meaning (pad% of the whole slip)', () => {
  const m = computePageMargins({ contentLenPx: 600, padPct: 20, tearGapDots: 0 });
  assert.equal(m.topMarginPx, 200); // 600*0.2/0.6
  assert.equal(m.slipLenPx, 1000);
  assert.equal(m.topMarginPx / m.slipLenPx, 0.2);
});

test('dynamic: G larger than the desired margin grows both margins to G', () => {
  const G = 120, content = 400;
  const m = computePageMargins({ contentLenPx: content, padPct: 5, tearGapDots: G });
  const s = checkInvariants(m, content, G);
  assert.equal(m.leadBlankRows, 0);
  assert.equal(s.top, G);
  assert.equal(s.bottom, G);
  assert.equal(m.feedDots, 2 * G);
});

test('dynamic: zero pad and zero G -> no blank at all', () => {
  const m = computePageMargins({ contentLenPx: 500, padPct: 0, tearGapDots: 0 });
  checkInvariants(m, 500, 0);
  assert.deepEqual([m.leadBlankRows, m.trailBlankRows, m.feedDots], [0, 0, 0]);
});

test('dynamic: zero pad with G -> both margins exactly G', () => {
  const m = computePageMargins({ contentLenPx: 500, padPct: 0, tearGapDots: 64 });
  const s = checkInvariants(m, 500, 64);
  assert.equal(s.top, 64);
  assert.equal(s.bottom, 64);
});

test('dynamic: minSlipLenPx pads short content symmetrically', () => {
  const G = 80;
  const m = computePageMargins({ contentLenPx: 200, padPct: 10, tearGapDots: G, minSlipLenPx: 480 });
  const s = checkInvariants(m, 200, G);
  assert.equal(s.top, s.bottom);
  assert.equal(s.len, 480);
});

test('dynamic: a forced minimum feed is balanced on the top', () => {
  const G = 80;
  const m = computePageMargins({ contentLenPx: 800, padPct: 10, tearGapDots: G, feedDots: 400 });
  const s = checkInvariants(m, 800, G);
  assert.ok(m.feedDots >= 400);
  assert.equal(s.top, s.bottom);
});

test('fixed: 11 cm slip is exactly 880 dots and centred', () => {
  const G = 80, page = 880, content = 600;
  const m = computePageMargins({ contentLenPx: content, pageLenPx: page, padPct: 10, tearGapDots: G });
  const s = checkInvariants(m, content, G);
  assert.equal(s.len, page);
  assert.equal(s.top, 140);
  assert.equal(s.bottom, 140);
  assert.equal(m.leadBlankRows, 60);
  assert.equal(m.feedDots, 220);
  assert.ok(m.centred);
});

test('fixed: odd free space puts the spare dot at the bottom', () => {
  const m = computePageMargins({ contentLenPx: 601, pageLenPx: 880, tearGapDots: 40 });
  const s = checkInvariants(m, 601, 40);
  assert.equal(s.len, 880);
  assert.equal(s.bottom - s.top, 1);
  assert.ok(m.centred);
});

test('fixed: margin smaller than G keeps the length, reports not centred', () => {
  const G = 120, page = 880, content = 800; // free 80 -> 40 each < G
  const m = computePageMargins({ contentLenPx: content, pageLenPx: page, tearGapDots: G });
  const s = checkInvariants(m, content, G);
  assert.equal(s.top, G);
  assert.equal(s.bottom, 0); // free 80 - G 120 < 0 -> clamps at 0
  assert.equal(s.len, G + content); // 920: slightly longer than the page, never negative
  assert.equal(m.centred, false);
});

test('fixed: content longer than the page -> no negative margins', () => {
  const m = computePageMargins({ contentLenPx: 1000, pageLenPx: 880, tearGapDots: 80 });
  const s = checkInvariants(m, 1000, 80);
  assert.equal(s.top, 80);
  assert.equal(s.bottom, 0);
  assert.equal(m.centred, false);
});

test('fixed: content sized with maxContentLenPx is always centred', () => {
  for (const G of [0, 40, 80, 120, 200]) {
    for (const pad of [0, 5, 10, 30]) {
      const page = 880;
      const content = maxContentLenPx({ pageLenPx: page, padPct: pad, tearGapDots: G });
      const m = computePageMargins({ contentLenPx: content, pageLenPx: page, padPct: pad, tearGapDots: G });
      const s = checkInvariants(m, content, G);
      assert.equal(s.len, page, `G=${G} pad=${pad}`);
      assert.ok(Math.abs(s.top - s.bottom) <= 1, `G=${G} pad=${pad}`);
      assert.ok(m.centred);
      assert.ok(s.top >= G && s.top >= Math.floor(page * pad / 100));
    }
  }
});

test('maxContentLenPx uses the larger of pad and G', () => {
  assert.equal(maxContentLenPx({ pageLenPx: 880, padPct: 10, tearGapDots: 40 }), 880 - 2 * 88);
  assert.equal(maxContentLenPx({ pageLenPx: 880, padPct: 5, tearGapDots: 120 }), 880 - 240);
  assert.equal(maxContentLenPx({ pageLenPx: 100, padPct: 0, tearGapDots: 80 }), 0);
});

test('garbage input is sanitised', () => {
  const m = computePageMargins({ contentLenPx: -5, padPct: 'x', tearGapDots: -10, feedDots: NaN });
  assert.deepEqual([m.leadBlankRows, m.trailBlankRows, m.feedDots], [0, 0, 0]);
  const m2 = computePageMargins({ contentLenPx: 100, padPct: 99 });
  assert.ok(m2.topMarginPx > 0 && Number.isFinite(m2.topMarginPx)); // pad clamped to 45%
});

test('helpers and constants', () => {
  assert.equal(mmToDots(DEFAULT_TEAR_GAP_MM), 80);
  assert.equal(mmToDots(12.5), 100);
  assert.equal(CALIBRATION.feedDots, 0);
});

test('absolute marginPx overrides padPct for dynamic slips, never below the tear gap', () => {
  const a = computePageMargins({ contentLenPx: 1000, padPct: 18, marginPx: 60, tearGapDots: 96 });
  assert.equal(a.topMarginPx, 96);          // start limited by the tear gap
  assert.equal(a.bottomMarginPx, 96);       // kept even with the start
  const b = computePageMargins({ contentLenPx: 1000, padPct: 18, marginPx: 150, tearGapDots: 96 });
  assert.equal(b.topMarginPx, 150);
  assert.equal(b.bottomMarginPx, 150);
  assert.equal(b.slipLenPx, 1300);
});
