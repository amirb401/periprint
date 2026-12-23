// Pocket Writing routine (pure logic, Node-testable). The performer writes
// blind on a black screen, letter by letter, usually all in the same spot.
// Each letter is cropped to its own ink and placed next to the previous one,
// left to right or right to left (Hebrew), so the slip reads as a word.
//
// A letter can take several strokes (ה, ק, t, x, the dot of i): a stroke that
// starts within JOIN_MS of the previous finger lift belongs to the same letter.
//
// Content shape (also sent over the relay and kept in held jobs):
//   { kind: 'strokes', dir: 'ltr'|'rtl', size: 'even'|'written', letters }
//   letters: [ { strokes: [[x0,y0,x1,y1,…], …] } | { pts: [x0,y0,…] } (one
//             stroke, older jobs) | { space: true } ]
//   Points are in screen px as captured; normalising happens at render time.

export const POCKET_GAP = 0.3;     // gap between letters, in letter heights
export const POCKET_SPACE = 0.7;   // word space, in letter heights
export const JOIN_MS = 500;        // a new stroke within this long of a lift joins the letter

// Height classes, relative to the word's typical letter height. A letter well
// below it is "short" (י, a dot, English x-height letters next to l/h); well
// above it is "tall" (ל, ק, ן, l, g). Below 3 letters there is no "typical".
export const SHORT_RATIO = 0.7;
export const TALL_RATIO = 1.4;
export const EVEN_SHORT = 0.55;    // 'even' height of a short letter
export const EVEN_TALL = 1.5;      // 'even' height of a tall letter

// Round captured points so a letter stays small in storage / over the relay.
export function packStroke(points) {
  const out = [];
  for (const p of points) out.push(Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10);
  return out;
}

// A letter's strokes, whichever shape it was stored in.
export function letterStrokes(l) {
  if (!l || l.space) return [];
  if (Array.isArray(l.strokes)) return l.strokes.filter((s) => Array.isArray(s) && s.length >= 2);
  return l.pts?.length >= 2 ? [l.pts] : [];
}

function bbox(strokes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const pts of strokes) {
    for (let i = 0; i + 1 < pts.length; i += 2) {
      const x = pts[i], y = pts[i + 1];
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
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
// points relative to each box's top-left, and y = where the box's top sits on
// the line (0 = top of a normal letter, 1 = its bottom).
//  size 'even':    normal letters are scaled to height 1, short ones to
//                  EVEN_SHORT, tall ones to EVEN_TALL, so י stays smaller than
//                  ו and ל / ק keep their reach. A flat or tiny mark (a dash, a
//                  dot) is not blown up: its scale is limited by its width and
//                  by the typical letter size.
//  size 'written': one shared scale (the typical letter = 1), so relative sizes
//                  survive, clamped to 0.4–1.8 of typical.
// Short and tall letters sit at the top or the bottom of the line, whichever
// edge they were written level with (compared with nearby normal letters):
// י hangs from the top, ק drops below, ל rises above. Unclear ones are centred.
export function normalizeLetters(letters, { size = 'even' } = {}) {
  const ink = (letters || []).filter((l) => letterStrokes(l).length);
  const boxes = ink.map((l) => bbox(letterStrokes(l)));
  const typical = median(boxes.map((b) => Math.max(b.h, b.w))) || 1;
  const typH = median(boxes.map((b) => b.h)) || typical;
  const cls = boxes.map((b) => {
    if (boxes.length < 3) return 'normal';
    const r = b.h / typH;
    return r < SHORT_RATIO ? 'short' : r > TALL_RATIO ? 'tall' : 'normal';
  });
  const normals = boxes.filter((_, j) => cls[j] === 'normal');
  const alignOf = (i) => {
    if (cls[i] === 'normal') return 'center';
    const near = [];
    for (let d = 1; d <= 2; d++) for (const j of [i - d, i + d]) if (cls[j] === 'normal') near.push(boxes[j]);
    const refs = near.length ? near : normals;
    if (!refs.length) return 'center';
    const b = boxes[i];
    const dTop = Math.abs(b.y0 - median(refs.map((r) => r.y0)));
    const dBot = Math.abs(b.y0 + b.h - median(refs.map((r) => r.y0 + r.h)));
    if (Math.abs(dTop - dBot) < 0.2 * typH) return 'center';
    return dTop < dBot ? 'top' : 'bottom';
  };

  let bi = 0;
  const out = [];
  for (const l of letters || []) {
    if (l?.space) { out.push({ space: true }); continue; }
    const strokes = letterStrokes(l);
    if (!strokes.length) continue;
    const i = bi++;
    const b = boxes[i];
    let k;
    if (size === 'written') {
      k = 1 / typH;
      const big = Math.max(b.h, b.w) * k;
      if (big > 1.8) k *= 1.8 / big;
      if (big > 0 && big < 0.4) k *= 0.4 / big;
    } else {
      k = 1 / Math.max(b.h, b.w * 0.5, typical * 0.25, 1e-6);
      if (cls[i] === 'short') k *= EVEN_SHORT;
      else if (cls[i] === 'tall') k *= EVEN_TALL;
    }
    const h = b.h * k;
    const align = alignOf(i);
    const y = align === 'top' ? 0 : align === 'bottom' ? 1 - h : (1 - h) / 2;
    const norm = strokes.map((pts) => pts.map((v, j) => (v - (j % 2 ? b.y0 : b.x0)) * k));
    out.push({ strokes: norm, w: b.w * k, h, y });
  }
  return out;
}

// Normalised letters -> one line. Returns { strokes: [[x,y,…]…], w, h } in
// letter-height units (one entry per pen stroke). 'rtl' puts the first letter
// on the right. Leading/trailing/doubled spaces are dropped.
export function layoutLine(norm, dir = 'ltr', { gap = POCKET_GAP, space = POCKET_SPACE } = {}) {
  const items = [];
  for (const n of norm) {
    if (n.space) { if (items.length && !items[items.length - 1].space) items.push(n); continue; }
    items.push(n);
  }
  while (items.length && items[items.length - 1].space) items.pop();
  const ink = items.filter((n) => !n.space);
  const yOf = (n) => (Number.isFinite(n.y) ? n.y : (1 - n.h) / 2);
  const minY = ink.length ? Math.min(...ink.map(yOf)) : 0;
  const maxY = ink.length ? Math.max(...ink.map((n) => yOf(n) + n.h)) : 0;
  const h = maxY - minY;
  // Widths along the line in writing order.
  const widths = items.map((n) => (n.space ? space : Math.max(n.w, 0)));
  const total = widths.reduce((a, w) => a + w, 0) + gap * Math.max(0, items.length - 1);
  const strokes = [];
  let cursor = 0;
  items.forEach((n, i) => {
    const w = widths[i];
    if (!n.space) {
      const left = dir === 'rtl' ? total - cursor - w : cursor;
      const top = yOf(n) - minY;
      for (const pts of n.strokes || [n.pts]) strokes.push(pts.map((v, j) => v + (j % 2 ? top : left)));
    }
    cursor += w + gap;
  });
  return { strokes, w: total, h };
}

export const letterCount = (letters) => (letters || []).filter((l) => !l?.space).length;

export function pocketLabel(content) {
  const n = letterCount(content?.letters);
  return `Pocket writing, ${n} letter${n === 1 ? '' : 's'}`;
}

// Gesture classifier for one finger lifting: a still press is a tap (space),
// anything that travelled is a stroke.
export const TAP_MAX_MS = 280;
export const MOVE_PX = 12;
export function classifyRelease({ ms, travel }) {
  if (travel < MOVE_PX) return ms <= TAP_MAX_MS ? 'tap' : 'none';
  return 'letter';
}
