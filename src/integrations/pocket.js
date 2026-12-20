// Pocket Writing routine (pure logic, Node-testable). The performer writes
// blind on a black screen, one swipe per letter, usually all in the same spot.
// Each letter is cropped to its own ink and placed next to the previous one,
// left to right or right to left (Hebrew), so the slip reads as a word.
//
// Content shape (also sent over the relay and kept in held jobs):
//   { kind: 'strokes', dir: 'ltr'|'rtl', size: 'even'|'written', letters }
//   letters: [ { pts: [x0,y0,x1,y1,…] } | { space: true } ]
//   Points are in screen px as captured; normalising happens at render time.

export const POCKET_GAP = 0.3;     // gap between letters, in letter heights
export const POCKET_SPACE = 0.7;   // word space, in letter heights

// Round captured points so a letter stays small in storage / over the relay.
export function packStroke(points) {
  const out = [];
  for (const p of points) out.push(Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10);
  return out;
}

function bbox(pts) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const x = pts[i], y = pts[i + 1];
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return { x0, y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

const median = (a) => {
  if (!a.length) return 0;
  const s = [...a].sort((p, q) => p - q);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// Letters -> boxes in "letter height" units (a normal letter is 1 tall), with
// points relative to each box's top-left.
//  size 'even':    every letter is scaled to the same height. A flat or tiny
//                  mark (a dash, a dot) is not blown up: its scale is limited by
//                  its width and by the typical letter size.
//  size 'written': one shared scale (the typical letter = 1), so relative sizes
//                  survive (Hebrew י vs ו), clamped to 0.4–1.8 of typical.
export function normalizeLetters(letters, { size = 'even' } = {}) {
  const ink = (letters || []).filter((l) => !l.space && l.pts?.length >= 2);
  const boxes = ink.map((l) => bbox(l.pts));
  const typical = median(boxes.map((b) => Math.max(b.h, b.w))) || 1;
  const typH = median(boxes.map((b) => b.h)) || typical;
  let bi = 0;
  const out = [];
  for (const l of letters || []) {
    if (l.space) { out.push({ space: true }); continue; }
    if (!(l.pts?.length >= 2)) continue;
    const b = boxes[bi++];
    let k;
    if (size === 'written') {
      k = 1 / typH;
      const big = Math.max(b.h, b.w) * k;
      if (big > 1.8) k *= 1.8 / big;
      if (big > 0 && big < 0.4) k *= 0.4 / big;
    } else {
      k = 1 / Math.max(b.h, b.w * 0.5, typical * 0.25, 1e-6);
    }
    const pts = l.pts.map((v, i) => (v - (i % 2 ? b.y0 : b.x0)) * k);
    out.push({ pts, w: b.w * k, h: b.h * k });
  }
  return out;
}

// Normalised letters -> one line. Returns { strokes: [[x,y,…]…], w, h } in
// letter-height units, letters vertically centred on the line. 'rtl' puts the
// first letter on the right. Leading/trailing/doubled spaces are dropped.
export function layoutLine(norm, dir = 'ltr', { gap = POCKET_GAP, space = POCKET_SPACE } = {}) {
  const items = [];
  for (const n of norm) {
    if (n.space) { if (items.length && !items[items.length - 1].space) items.push(n); continue; }
    items.push(n);
  }
  while (items.length && items[items.length - 1].space) items.pop();
  const h = items.reduce((m, n) => (n.space ? m : Math.max(m, n.h)), 0);
  // Widths along the line in writing order.
  const widths = items.map((n) => (n.space ? space : Math.max(n.w, 0)));
  const total = widths.reduce((a, w) => a + w, 0) + gap * Math.max(0, items.length - 1);
  const strokes = [];
  let cursor = 0;
  items.forEach((n, i) => {
    const w = widths[i];
    if (!n.space) {
      const left = dir === 'rtl' ? total - cursor - w : cursor;
      const top = (h - n.h) / 2;
      strokes.push(n.pts.map((v, j) => v + (j % 2 ? top : left)));
    }
    cursor += w + gap;
  });
  return { strokes, w: total, h };
}

export const letterCount = (letters) => (letters || []).filter((l) => !l.space).length;

export function pocketLabel(content) {
  const n = letterCount(content?.letters);
  return `Pocket writing, ${n} letter${n === 1 ? '' : 's'}`;
}

// Gesture classifier for one finger lifting: a still press is a tap (space),
// anything that travelled is a letter.
export const TAP_MAX_MS = 280;
export const MOVE_PX = 12;
export function classifyRelease({ ms, travel }) {
  if (travel < MOVE_PX) return ms <= TAP_MAX_MS ? 'tap' : 'none';
  return 'letter';
}
