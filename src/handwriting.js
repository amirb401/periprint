// "My handwriting": the performer records each character a few times with a
// finger; predictions are then composed from their own strokes and drawn with a
// felt-tip brush. The core (normalise / simplify / compose / missing) is pure
// and DOM-free (tests/handwriting.test.mjs runs it in Node); only
// renderHandwriting touches canvas (through render.js helpers).
//
// ─── Glyph set format (JSON, stored by the UI) ───────────────────────────────
//   { v: 1, glyphs: { '7': [sample, sample, ...], 'A': [...], ... } }
//   sample = { w, strokes: [ [[x, y], [x, y, p], ...], ... ] }
//     em box: y 0..1 top→bottom, BASELINE at y = 0.8, cap line at y = 0.1
//     (so a capital/digit is ~0.7 em tall); x 0..w (w = ink width in em, the
//     sample is shifted so its leftmost ink is at x = 0). Coordinates rounded to
//     3 decimals, p (pressure 0..1) only kept when it actually varies. Strokes
//     are RDP-simplified (~0.0035 em), so a full 0–9 A–Z set × 3 samples is
//     typically 40–90 KB of JSON (limit 150 KB; see glyphSetBytes()).
//
// ─── Recording pad (UI) ──────────────────────────────────────────────────────
// Square-ish pad; draw a baseline at 80% of its height and a cap line at 10%.
// Collect pointer points per stroke in pad pixels ({x,y,pressure} or [x,y,p]),
// then: set = addSample(set, char, normaliseSample(strokes, { width, height })).

import { fitAndPlace, roughenInk, cropInk, fallbackFor } from './render.js';
import { graphemes, visualOrder, scriptOf } from './bidi.js';

/** Character sets for the recorder UI (Hebrew final forms are separate keys). */
export const CHARSETS = Object.freeze({
  digits: '0123456789',
  latinUpper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  latinLower: 'abcdefghijklmnopqrstuvwxyz',
  hebrew: 'אבגדהוזחטיכךלמםנןסעפףצץקרשת',
  punctuation: '.,!?-:\'"()+=/&%#@₪',
});

export const BASELINE = 0.8;
export const CAPLINE = 0.1;
const RDP_EPS = 0.0035;
const r3 = (v) => Math.round(v * 1000) / 1000;
const r2 = (v) => Math.round(v * 100) / 100;

// Deterministic PRNG (mulberry32): same seed -> same handwriting variation.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function hashStr(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** Ramer–Douglas–Peucker on [[x,y,...], ...]; keeps endpoints. */
export function rdp(points, eps = RDP_EPS) {
  if (points.length <= 2) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = points[a], [bx, by] = points[b];
    const dx = bx - ax, dy = by - ay;
    const len = Math.hypot(dx, dy);
    let maxD = -1, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = points[i];
      const d = len < 1e-12 ? Math.hypot(px - ax, py - ay) : Math.abs(dy * px - dx * py + bx * ay - by * ax) / len;
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > eps) { keep[idx] = 1; stack.push([a, idx], [idx, b]); }
  }
  return points.filter((_, i) => keep[i]);
}

const toPt = (p) => (Array.isArray(p) ? [p[0], p[1], p[2]] : [p.x, p.y, p.pressure ?? p.p]);

/**
 * Pointer strokes (pad pixels) -> normalised sample, or null if nothing drawn.
 * rawStrokes: [[{x,y,pressure?} | [x,y,p?], ...], ...]; padBox: { width, height }.
 * Scale: pad height == 1 em (keeps the pad's baseline at 0.8 / cap line at 0.1).
 */
export function normaliseSample(rawStrokes, padBox, { eps = RDP_EPS } = {}) {
  const H = padBox?.height || 1;
  const strokes = (rawStrokes || [])
    .map((s) => (s || []).map(toPt).filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))
      .map(([x, y, p]) => [x / H, y / H, p]))
    .filter((s) => s.length);
  if (!strokes.length) return null;
  let minX = Infinity, maxX = -Infinity, pMin = Infinity, pMax = -Infinity;
  for (const s of strokes) for (const [x, , p] of s) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    if (Number.isFinite(p)) { pMin = Math.min(pMin, p); pMax = Math.max(pMax, p); }
  }
  const keepP = pMax - pMin > 0.05;
  const out = strokes.map((s) => {
    // drop consecutive duplicates, then simplify
    const dedup = s.filter((p, i) => i === 0 || Math.hypot(p[0] - s[i - 1][0], p[1] - s[i - 1][1]) > 1e-4);
    return rdp(dedup, eps).map(([x, y, p]) => {
      const q = [r3(x - minX), r3(y)];
      if (keepP) q.push(r2(Number.isFinite(p) ? p : 0.5));
      return q;
    });
  });
  return { w: r3(Math.max(0.02, maxX - minX)), strokes: out };
}

export const emptyGlyphSet = () => ({ v: 1, glyphs: {} });

/** Return a NEW set with `sample` added for `ch` (keeps the newest maxSamples). */
export function addSample(set, ch, sample, maxSamples = 5) {
  const base = set && set.v === 1 && set.glyphs ? set : emptyGlyphSet();
  if (!sample || !ch) return base;
  const list = [...(base.glyphs[ch] || []), sample].slice(-maxSamples);
  return { v: 1, glyphs: { ...base.glyphs, [ch]: list } };
}

/** Size of the stored JSON in bytes (UTF-16 code units ≈ bytes for this ASCII JSON). */
export const glyphSetBytes = (set) => JSON.stringify(set || emptyGlyphSet()).length;

// Sample lookup: exact grapheme, then other letter case, then the base letter
// without marks (e.g. niqqud) — Hebrew final forms (ך ם ן ף ץ) are their own keys.
const stripMarks = (g) => g.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC');
function samplesFor(set, g) {
  const gl = set?.glyphs;
  if (!gl || !g) return null;
  for (const k of [g, g.toUpperCase(), g.toLowerCase(), stripMarks(g)]) {
    if (k && Array.isArray(gl[k]) && gl[k].length) return gl[k];
  }
  return null;
}

/** Graphemes in `text` (unique, in order, whitespace ignored) that have no samples. */
export function missingChars(text, glyphSet) {
  const seen = new Set(), out = [];
  for (const g of graphemes(text || '')) {
    if (!g.trim() || seen.has(g)) continue;
    seen.add(g);
    if (!samplesFor(glyphSet, g) && !(MIRROR_PAIRS[g] && samplesFor(glyphSet, MIRROR_PAIRS[g]))) out.push(g);
  }
  return out;
}
const MIRROR_PAIRS = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<' };

// Smooth seeded 1-D noise in [-1, 1] (for the slow baseline drift).
function noise1(seed) {
  const h = (i) => {
    let t = Math.imul(i, 374761393) ^ Math.imul(seed | 0, 668265263);
    t = Math.imul(t ^ (t >>> 13), 1274126177);
    return ((t ^ (t >>> 16)) >>> 0) / 4294967296;
  };
  return (x) => {
    const i = Math.floor(x); let f = x - i;
    f = f * f * (3 - 2 * f);
    return (h(i) + (h(i + 1) - h(i)) * f) * 2 - 1;
  };
}

/**
 * Lay out `text` from the glyph set, in em units (y down; line i's baseline at
 * 0.8 + i·lineSpacing). Lines are laid out in bidi VISUAL order (Hebrew right
 * to left, numbers LTR, mirrored brackets) and each is centred on its own ink.
 * Per glyph: a random sample (never the same sample twice in a row for a char
 * when it has ≥2); `variation` (0..1, default 1) = size ±5%; `scatter`
 * (0..100, default 25) = placement: baseline ±2.5% of cap height, x ±1.5%,
 * rotation ±1.5° at 25 (×4 at 100), 60% of it a slow drift along the line.
 * After placement each glyph is pushed right until its ink box clears the
 * previous one by ≥ letterSpacing/2, so letters never touch.
 * Unknown graphemes become `fallbacks` (draw them with a font: em box
 * x..x+w, baseline y, font-size 1 em) and are listed in `missing`.
 * @returns {{ strokes: number[][][], fallbacks: {ch,x,y,w}[], missing: string[],
 *             bbox: {x0,y0,x1,y1,w,h} | null }}  bbox = point extent (add pen width)
 */
export function composeHandwriting(text, glyphSet, opts = {}) {
  const {
    seed = 1, letterSpacing = 0.1, wordSpacing = 0.42, lineSpacing = 1.2, variation = 1, scatter = 25,
    fallbackWidth = 0.55, align = 'center', direction = 'auto', tiltDeg = 0,
  } = opts;
  const rand = mulberry32(seed >>> 0 || 1);
  const drift = [noise1(seed ^ 0x1234567), noise1(seed ^ 0x7654321), noise1(seed ^ 0x2468ace)];
  const v = Math.max(0, Math.min(1, variation));
  const s = Math.max(0, Math.min(100, scatter)) / 25;
  const capH = BASELINE - CAPLINE;
  const lastIdx = new Map();
  const strokes = [], fallbacks = [], missing = [];
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const minGap = letterSpacing * 0.5;
  lines.forEach((line, li) => {
    const lineStrokes = [], lineFalls = [];
    let pen = 0, started = false, prevRight = -Infinity, gi = 0;
    for (const it of visualOrder(line, { direction }).items) {
      const ch = it.glyph;
      if (!ch.trim()) { if (started) pen += wordSpacing; prevRight = -Infinity; continue; }
      if (started) pen += letterSpacing;
      started = true;
      let samples = samplesFor(glyphSet, ch), flip = false;
      if (!samples && ch !== it.g) { samples = samplesFor(glyphSet, it.g); flip = !!samples; } // mirror a recorded bracket
      if (!samples) {
        let x = pen;
        if (x < prevRight + minGap) { pen += prevRight + minGap - x; x = pen; }
        lineFalls.push({ ch, x, y: BASELINE + li * lineSpacing, w: fallbackWidth });
        if (!missing.includes(it.g)) missing.push(it.g);
        pen += fallbackWidth;
        prevRight = x + fallbackWidth;
        gi++;
        continue;
      }
      let idx = Math.floor(rand() * samples.length);
      if (samples.length > 1 && idx === lastIdx.get(ch)) idx = (idx + 1 + Math.floor(rand() * (samples.length - 1))) % samples.length;
      lastIdx.set(ch, idx);
      const smp = samples[idx];
      const sc = 1 + (rand() - 0.5) * 0.1 * v;
      const j1 = (rand() - 0.5) * 2, j2 = (rand() - 0.5) * 2, j3 = (rand() - 0.5) * 2;
      const t = gi * 0.35 + 0.5;
      const dy = s * capH * 0.025 * (0.6 * drift[0](t) + 0.4 * j1);
      const dx = s * capH * 0.015 * (0.4 * drift[1](t) + 0.6 * j2);
      const rot = (s * 1.5 * (0.5 * drift[2](t) + 0.5 * j3) * Math.PI) / 180;
      const cos = Math.cos(rot), sin = Math.sin(rot);
      const pvx = smp.w / 2, pvy = (BASELINE + CAPLINE) / 2; // pivot: middle of a capital
      const oy = pvy + dy + li * lineSpacing;
      const pts = smp.strokes.map((st) => st.map((pt) => {
        const x = ((flip ? smp.w - pt[0] : pt[0]) - pvx) * sc, y = (pt[1] - pvy) * sc;
        const q = [x * cos - y * sin, oy + x * sin + y * cos];
        if (pt.length > 2) q.push(pt[2]);
        return q;
      }));
      let gx0 = Infinity, gx1 = -Infinity;
      for (const st of pts) for (const p of st) { gx0 = Math.min(gx0, p[0]); gx1 = Math.max(gx1, p[0]); }
      let ox = pen + (smp.w * sc) / 2 + dx;
      if (ox + gx0 < prevRight + minGap) { const need = prevRight + minGap - (ox + gx0); ox += need; pen += need; }
      for (const st of pts) { for (const p of st) p[0] += ox; lineStrokes.push(st); }
      prevRight = ox + gx1;
      pen += smp.w * sc;
      gi++;
    }
    // centre this line on its own ink
    let x0 = Infinity, x1 = -Infinity;
    for (const st of lineStrokes) for (const p of st) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); }
    for (const f of lineFalls) { x0 = Math.min(x0, f.x); x1 = Math.max(x1, f.x + f.w); }
    if (x0 === Infinity) return;
    const shift = align === 'center' ? -(x0 + x1) / 2 : -x0;
    for (const st of lineStrokes) { for (const p of st) p[0] += shift; strokes.push(st); }
    for (const f of lineFalls) { f.x += shift; fallbacks.push(f); }
  });
  // Whole-block tilt (tiltDeg, ±25% per seed, random up/down) about its centre.
  if (tiltDeg > 0 && strokes.length) {
    const tr = mulberry32(((seed >>> 0) ^ 0x51ed270b) || 1);
    const a = ((tr() < 0.5 ? -1 : 1) * Math.min(10, tiltDeg) * (0.75 + 0.5 * tr()) * Math.PI) / 180;
    let cx = 0, cy = 0, n = 0;
    for (const st of strokes) for (const p of st) { cx += p[0]; cy += p[1]; n++; }
    cx /= n; cy /= n;
    const c = Math.cos(a), s = Math.sin(a);
    for (const st of strokes) for (const p of st) {
      const dx = p[0] - cx, dy = p[1] - cy;
      p[0] = cx + dx * c - dy * s; p[1] = cy + dx * s + dy * c;
    }
  }
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  for (const st of strokes) for (const [x, y] of st) {
    bx0 = Math.min(bx0, x); bx1 = Math.max(bx1, x); by0 = Math.min(by0, y); by1 = Math.max(by1, y);
  }
  for (const f of fallbacks) {
    bx0 = Math.min(bx0, f.x); bx1 = Math.max(bx1, f.x + f.w);
    by0 = Math.min(by0, f.y - 0.72); by1 = Math.max(by1, f.y);
  }
  const bbox = bx0 === Infinity ? null : { x0: bx0, y0: by0, x1: bx1, y1: by1, w: bx1 - bx0, h: by1 - by0 };
  return { strokes, fallbacks, missing, bbox };
}

/**
 * Render `text` in the performer's handwriting: canvas `W` px wide, ink-box
 * centred, same layout options as renderText:
 *   orientation ('fill'|'upright'), sizePct (58), fitLengthPx, paddingPct (10),
 *   trim, trimSlackPx, seed (default hash of text),
 *   strokePct (100) pen width as % of penMm (50–140; min 2 px), so the same
 *   control as renderText's strokePct,
 *   penMm (1.2) felt-tip width on paper, dotsPerMm (8 = across resolution:
 *   8 for A6 384 px, 12 for A6+ 576 px), roughness (0.35),
 *   letterSpacing / wordSpacing / lineSpacing / variation (see compose),
 *   scatter (25) / variation (1) / direction ('auto'): see composeHandwriting,
 *   fallbackFont / fallbackWeight: face for unrecorded graphemes; default
 *   fallbackFor(script) per grapheme (Gveret Levin for Hebrew, Gloria for Latin).
 */
export function renderHandwriting(text, W, glyphSet, opts = {}) {
  const {
    penMm = 1.2, dotsPerMm = 8, roughness = 0.35,
  } = opts;
  const seed = (opts.seed ?? hashStr(String(text || ''))) >>> 0;
  const comp = composeHandwriting(text, glyphSet, { ...opts, seed });
  const strokePct = Math.min(140, Math.max(50, Number(opts.strokePct) || 100));
  const penPx = Math.max(2, (penMm * dotsPerMm * strokePct) / 100);
  if (!comp.bbox) return fitAndPlace(() => null, { w: 1, h: 1 }, W, opts);
  const { bbox } = comp;
  const build = (s) => {
    const mg = Math.ceil(penPx) + 6;
    const ox = mg - bbox.x0 * s, oy = mg - bbox.y0 * s;
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.ceil(bbox.w * s + 2 * mg));
    c.height = Math.max(1, Math.ceil(bbox.h * s + 2 * mg));
    const x = c.getContext('2d', { willReadFrequently: true });
    x.strokeStyle = '#000';
    x.fillStyle = '#000';
    x.lineCap = 'round';
    x.lineJoin = 'round';
    comp.strokes.forEach((st, si) => {
      const wob = mulberry32((seed ^ Math.imul(si + 1, 0x85ebca6b)) >>> 0);
      const ph = wob() * 6.283, freq = 3 + wob() * 3;
      if (st.length === 1) {
        x.beginPath();
        x.arc(ox + st[0][0] * s, oy + st[0][1] * s, penPx / 2, 0, Math.PI * 2);
        x.fill();
        return;
      }
      let dist = 0;
      for (let i = 1; i < st.length; i++) {
        const a = st[i - 1], b = st[i];
        dist += Math.hypot(b[0] - a[0], b[1] - a[1]);
        const pr = b.length > 2 ? 0.85 + 0.3 * b[2] : 1;                 // pressure, if recorded
        const wv = 1 + 0.08 * Math.sin(dist * freq * 6.283 + ph);       // subtle felt-tip variation
        x.lineWidth = Math.max(1, penPx * pr * wv);
        x.beginPath();
        x.moveTo(ox + a[0] * s, oy + a[1] * s);
        x.lineTo(ox + b[0] * s, oy + b[1] * s);
        x.stroke();
      }
    });
    if (comp.fallbacks.length) {
      x.textAlign = 'left';
      x.textBaseline = 'alphabetic';
      for (const f of comp.fallbacks) {
        const fb = fallbackFor(scriptOf(f.ch)) || fallbackFor('latin');
        x.font = `${opts.fallbackWeight || fb.weight} ${Math.max(4, s)}px ${opts.fallbackFont || fb.family}`;
        x.fillText(`\u202D${f.ch}\u202C`, ox + f.x * s, oy + f.y * s);
      }
    }
    return roughness > 0 ? cropInk(roughenInk(c, { seed, roughness, strokePx: penPx })) : cropInk(c);
  };
  return fitAndPlace(build, { w: bbox.w, h: bbox.h }, W, { ...opts, fixedPx: penPx, minScale: 2, maxScale: 20000 });
}
