import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLetters, layoutLine, packStroke, letterCount, pocketLabel, classifyRelease, letterStrokes, POCKET_GAP, POCKET_SPACE, EVEN_SHORT, EVEN_TALL } from '../src/integrations/pocket.js';

// A vertical bar written at (x, y) with height hh, and a box w×h.
const bar = (x, y, hh) => ({ pts: [x, y, x, y + hh] });
const box = (x, y, w, h) => ({ pts: [x, y, x + w, y, x + w, y + h, x, y + h] });

test('packStroke rounds to 0.1 px and flattens', () => {
  assert.deepEqual(packStroke([{ x: 1.234, y: 5.678 }, { x: 2, y: 3 }]), [1.2, 5.7, 2, 3]);
});

test('normalizeLetters even: every letter becomes 1 tall, wherever it was written', () => {
  const n = normalizeLetters([box(100, 100, 50, 100), box(300, 20, 20, 40)]);
  assert.equal(n.length, 2);
  for (const l of n) assert.ok(Math.abs(l.h - 1) < 1e-9);
  assert.ok(Math.abs(n[0].w - 0.5) < 1e-9);
  // points are relative to the letter's own top-left
  assert.deepEqual(n[1].strokes[0].slice(0, 2), [0, 0]);
});

test('normalizeLetters even: a dash is not blown up to letter height', () => {
  const n = normalizeLetters([box(0, 0, 60, 100), box(0, 0, 60, 100), box(0, 50, 80, 2)]);
  const dash = n[2];
  assert.ok(dash.h < 0.1, `dash height ${dash.h}`);
  assert.ok(dash.w <= 2.01);
});

test('normalizeLetters written: keeps relative size, clamps outliers', () => {
  const n = normalizeLetters([box(0, 0, 50, 100), box(0, 0, 25, 50), box(0, 0, 50, 100), box(0, 0, 100, 400)], { size: 'written' });
  assert.ok(Math.abs(n[0].h - 1) < 1e-9);
  assert.ok(Math.abs(n[1].h - 0.5) < 1e-9);
  assert.ok(Math.abs(n[3].h - 1.8) < 1e-9, `outlier clamped to 1.8, got ${n[3].h}`);
});

test('normalizeLetters keeps spaces in order and drops empty strokes', () => {
  const n = normalizeLetters([bar(0, 0, 10), { space: true }, { pts: [] }, bar(5, 5, 10)]);
  assert.deepEqual(n.map((l) => !!l.space), [false, true, false]);
});

test('layoutLine ltr: first letter on the left, gaps between', () => {
  const n = normalizeLetters([box(0, 0, 100, 100), box(0, 0, 50, 100)]);
  const line = layoutLine(n, 'ltr');
  assert.ok(Math.abs(line.w - (1 + POCKET_GAP + 0.5)) < 1e-9);
  assert.equal(line.h, 1);
  assert.equal(line.strokes[0][0], 0);                    // first letter starts at x=0
  assert.ok(Math.abs(line.strokes[1][0] - (1 + POCKET_GAP)) < 1e-9);
});

test('layoutLine rtl: first letter on the right', () => {
  const n = normalizeLetters([box(0, 0, 100, 100), box(0, 0, 50, 100)]);
  const line = layoutLine(n, 'rtl');
  const xs = (s) => s.filter((_, i) => i % 2 === 0);
  assert.ok(Math.abs(Math.max(...xs(line.strokes[0])) - line.w) < 1e-9); // first letter touches the right edge
  assert.equal(Math.min(...xs(line.strokes[1])), 0);                      // second letter at the left
});

test('layoutLine: spaces add a word gap; leading, trailing and doubled spaces are dropped', () => {
  const S = { space: true };
  const n = normalizeLetters([S, box(0, 0, 100, 100), S, S, box(0, 0, 100, 100), S]);
  const line = layoutLine(n, 'ltr');
  assert.equal(line.strokes.length, 2);
  assert.ok(Math.abs(line.w - (1 + POCKET_GAP + POCKET_SPACE + POCKET_GAP + 1)) < 1e-9);
});

const ysOf = (s) => s.filter((_, i) => i % 2 === 1);

test('layoutLine: a short letter written mid-height is centred vertically', () => {
  const n = normalizeLetters([box(0, 0, 50, 100), box(0, 25, 50, 50), box(0, 0, 50, 100)], { size: 'written' });
  const line = layoutLine(n, 'ltr');
  assert.ok(Math.abs(Math.min(...ysOf(line.strokes[1])) - 0.25) < 1e-9);
});

test('layoutLine: a short letter written at the top hangs from the top (י)', () => {
  const n = normalizeLetters([box(0, 0, 50, 100), box(0, 0, 20, 40), box(0, 0, 50, 100)], { size: 'written' });
  const line = layoutLine(n, 'rtl');
  assert.equal(Math.min(...ysOf(line.strokes[1])), 0);
  assert.equal(line.h, 1);
});

test('normalizeLetters even: י stays shorter than ו', () => {
  // ה, ו, י, ה — all in the same spot, י written short at the top.
  const n = normalizeLetters([box(0, 0, 60, 100), box(0, 0, 15, 100), box(0, 0, 15, 40), box(0, 0, 60, 100)]);
  assert.ok(Math.abs(n[1].h - 1) < 1e-9, `ו height ${n[1].h}`);
  assert.ok(Math.abs(n[2].h - EVEN_SHORT) < 1e-9, `י height ${n[2].h}`);
  assert.equal(n[2].y, 0); // hangs from the top
});

test('normalizeLetters even: tall letters keep their reach, up (ל) or down (ק)', () => {
  const lamed = box(0, -60, 50, 160);  // bottom level with the others, rises above
  const qof = box(0, 0, 50, 160);      // top level with the others, drops below
  const n = normalizeLetters([box(0, 0, 50, 100), lamed, box(0, 0, 50, 100), qof, box(0, 0, 50, 100)]);
  assert.ok(Math.abs(n[1].h - EVEN_TALL) < 1e-9);
  assert.ok(Math.abs(n[1].y - (1 - EVEN_TALL)) < 1e-9); // bottom on the line
  assert.equal(n[3].y, 0);                              // top on the line
  const line = layoutLine(n, 'rtl');
  assert.ok(Math.abs(line.h - (2 * EVEN_TALL - 1)) < 1e-9);
});

test('a letter with several strokes is cropped and placed as one', () => {
  // "t": a vertical bar and a crossbar, one letter.
  const t = { strokes: [[25, 0, 25, 100], [0, 30, 50, 30]] };
  const n = normalizeLetters([t, box(0, 0, 50, 100)]);
  assert.equal(n.length, 2);
  assert.equal(n[0].strokes.length, 2);
  assert.ok(Math.abs(n[0].w - 0.5) < 1e-9);
  const line = layoutLine(n, 'ltr');
  assert.equal(line.strokes.length, 3);                  // each pen stroke drawn on its own
  assert.ok(Math.abs(line.w - (0.5 + POCKET_GAP + 0.5)) < 1e-9);
});

test('letterStrokes reads new and old letter shapes', () => {
  assert.deepEqual(letterStrokes({ pts: [1, 2, 3, 4] }), [[1, 2, 3, 4]]);
  assert.deepEqual(letterStrokes({ strokes: [[1, 2], [], [3, 4, 5, 6]] }), [[1, 2], [3, 4, 5, 6]]);
  assert.deepEqual(letterStrokes({ space: true }), []);
});

test('letterCount / pocketLabel ignore spaces', () => {
  const letters = [bar(0, 0, 1), { space: true }, bar(0, 0, 1)];
  assert.equal(letterCount(letters), 2);
  assert.equal(pocketLabel({ letters }), 'Pocket writing, 2 letters');
  assert.equal(pocketLabel({ letters: [bar(0, 0, 1)] }), 'Pocket writing, 1 letter');
});

test('classifyRelease: still + quick = tap, still + slow = nothing, moved = letter', () => {
  assert.equal(classifyRelease({ ms: 120, travel: 3 }), 'tap');
  assert.equal(classifyRelease({ ms: 900, travel: 3 }), 'none');
  assert.equal(classifyRelease({ ms: 120, travel: 40 }), 'letter');
});
