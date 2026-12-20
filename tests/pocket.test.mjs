import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLetters, layoutLine, packStroke, letterCount, pocketLabel, classifyRelease, POCKET_GAP, POCKET_SPACE } from '../src/integrations/pocket.js';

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
  assert.deepEqual(n[1].pts.slice(0, 2), [0, 0]);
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

test('layoutLine: shorter letters are centred vertically', () => {
  const n = normalizeLetters([box(0, 0, 50, 100), box(0, 0, 50, 50), box(0, 0, 50, 100)], { size: 'written' });
  const line = layoutLine(n, 'ltr');
  const ys = line.strokes[1].filter((_, i) => i % 2 === 1);
  assert.ok(Math.abs(Math.min(...ys) - 0.25) < 1e-9);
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
