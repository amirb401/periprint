// Render pipeline: turn text or a drawing into a 1-bit raster the printer wants.
// Everything renders onto a canvas whose width == the printer's pixel width,
// then gets packed to bytes (8 px/byte, MSB = leftmost, dark pixel -> bit 1).
//
// Centring is done on real INK, not font metrics: fonts like Permanent Marker
// and Caveat have big asymmetric ascent/descent and side bearings, so centring
// the em box (textBaseline 'middle', measureText().width) leaves the visible
// glyphs off-centre. We rasterise, scan pixels for the ink bounding box and
// place that box so its centre lands on the page centre (±0.5 px).
//
// Recommended call order in app.js (text). All composition is in SQUARE pixels
// at the across-paper resolution W (384 for A6, 576 for A6+), so 1 px along the
// paper == 1 ESC J feed unit; the printer's row aspect is fixed only at the very
// end by canvasToRaster's yScale.
//   const f = FONT_CATALOG.find((e) => e.key === settings.font);
//   const usable = fixedDots ? maxContentLenPx({ pageLenPx: fixedDots, padPct, tearGapDots: G }) : 0;
//   let c = renderText(text, W, { orientation, font: f.family, fontWeight: f.weight, style: 'sharpie',
//                                 sizePct, fitLengthPx: usable, paddingPct: 0, trim: true });
//   // (handwriting instead: renderHandwriting(text, W, glyphSet, { same opts, penMm, dotsPerMm }))
//   // optional effects — for 'sharpie' leave faint OFF and jitter OFF (it has its own variation):
//   c = applyWeight(c, w); c = applyJitter(c, j, seed); c = applyFaint(c, f, seed);
//   c = centerInk(c);                                   // tight crop + re-centre after effects
//   const m = computePageMargins({ contentLenPx: c.height, pageLenPx: fixedDots, padPct, tearGapDots: G,
//                                  minSlipLenPx: dynamic ? mmToDots(pageMm, dotsPerMm) : 0 });
//   preview  <- composeSlip(c, m, { preview: true })    // what the torn slip looks like (square px)
//   printing <- canvasToRaster(composeSlip(c, m), rowBytes, 128, { yScale: settings.rowScale })
//               + buildJob(..., { feed: m.feedDots })    // feed stays in feed units = layout px
// Drawings: c = centerInk(drawCanvas, { fit: true, fitLenPx: usable }) then the same margins step.

import { visualOrder, scriptOf } from './bidi.js';

/**
 * Fonts the UI can offer. Build the picker and @font-face rules from this:
 *   @font-face { font-family: <cssFamily>; src: url(<file>); font-weight: <faceWeight ?? weight>; }
 * and pass { font: family, fontWeight: weight } to renderText. `file` null =
 * system font. recommendedSizePct = a good sizePct default for that face
 * (they differ in how much ink a glyph has); defaultStrokePct = the strokePct
 * that face should get by default (renderText applies it automatically when
 * `font` is a catalog family and no strokePct is passed). `scripts` = which
 * scripts the face really covers ('latin' includes digits/punctuation).
 * Default face: DEFAULT_FONT_KEY; Hebrew fallback: HEBREW_FALLBACK_KEY.
 * Licences: fonts/<Name>-OFL.txt.
 *
 * Per-grapheme fallback: any grapheme whose script the selected face doesn't
 * cover is drawn with fallbackFor(script) — Gveret Levin for Hebrew, Gloria for
 * Latin — never a system font. So "LOVE אהבה" in Gloria = Gloria + Gveret.
 */
export const FONT_CATALOG = Object.freeze([
  { key: 'gloria', label: 'Gloria Hallelujah', family: '"Gloria Hallelujah", cursive', cssFamily: 'Gloria Hallelujah', file: 'fonts/GloriaHallelujah.ttf', weight: '400', recommendedSizePct: 29, defaultStrokePct: 100, scripts: ['latin'] },
  { key: 'gveret', label: 'Gveret Levin (עברית)', family: '"Gveret Levin", cursive', cssFamily: 'Gveret Levin', file: 'fonts/GveretLevin-Regular.ttf', weight: '400', recommendedSizePct: 29, defaultStrokePct: 100, scripts: ['hebrew', 'latin'] },
  { key: 'amatic', label: 'Amatic SC Bold (עברית)', family: '"Amatic SC", cursive', cssFamily: 'Amatic SC', file: 'fonts/AmaticSC-Bold.ttf', weight: '700', recommendedSizePct: 33, defaultStrokePct: 140, scripts: ['hebrew', 'latin'] },
  { key: 'marker', label: 'Permanent Marker', family: '"Permanent Marker", cursive', cssFamily: 'Permanent Marker', file: 'fonts/PermanentMarker.ttf', weight: '400', recommendedSizePct: 28, defaultStrokePct: 67, scripts: ['latin'] },
  { key: 'kalam', label: 'Kalam (felt tip)', family: '"Kalam", cursive', cssFamily: 'Kalam', file: 'fonts/Kalam-Bold.ttf', weight: '700', recommendedSizePct: 29, defaultStrokePct: 75, scripts: ['latin'] },
  { key: 'gochi', label: 'Gochi Hand', family: '"Gochi Hand", cursive', cssFamily: 'Gochi Hand', file: 'fonts/GochiHand-Regular.ttf', weight: '400', recommendedSizePct: 28, defaultStrokePct: 100, scripts: ['latin'] },
  { key: 'caveat', label: 'Caveat', family: '"Caveat", cursive', cssFamily: 'Caveat', file: 'fonts/Caveat.ttf', weight: '700', faceWeight: '400 700', recommendedSizePct: 31, defaultStrokePct: 100, scripts: ['latin'] },
  // Arial has Hebrew on most systems, but it's exactly the "printed" look we avoid: Latin only here.
  { key: 'clean', label: 'Clean (Arial)', family: 'Arial, Helvetica, sans-serif', cssFamily: null, file: null, weight: '700', recommendedSizePct: 29, defaultStrokePct: 100, scripts: ['latin'] },
].map((f) => Object.freeze({ ...f, scripts: Object.freeze(f.scripts) })));
export const DEFAULT_FONT_KEY = 'gloria';
export const HEBREW_FALLBACK_KEY = 'gveret';
export const fontByKey = (key) => FONT_CATALOG.find((f) => f.key === key) || FONT_CATALOG.find((f) => f.key === DEFAULT_FONT_KEY);
const catalogByFamily = (family) => FONT_CATALOG.find((f) => f.family === family);
export { detectScripts, scriptOf, visualOrder, graphemes } from './bidi.js';

/** Catalog face used for graphemes of `script` the selected face lacks (null = none bundled). */
export function fallbackFor(script) {
  if (script === 'hebrew') return fontByKey(HEBREW_FALLBACK_KEY);
  if (script === 'latin' || script === 'digit' || script === 'common') return fontByKey(DEFAULT_FONT_KEY);
  return null;
}

const firstFamily = (family) => String(family || '').split(',')[0].trim().replace(/^["']|["']$/g, '');
/**
 * Does the (loaded) font `cssFamily` itself contain a glyph for `grapheme`?
 * Measured: the grapheme is drawn with "<family>, <probe>" for several very
 * different probe fallbacks; identical metrics => the family supplied it.
 * Cached; the cache is cleared when web fonts finish loading.
 */
export function fontHasGlyph(cssFamily, grapheme, weight = '400') {
  const key = `\u0002${weight}|${cssFamily}|${grapheme}`;
  const hit = measureCache.get(key);
  if (hit !== undefined) return hit;
  const probe = ctx2d(makeCanvas(1, 1));
  const sig = (fb) => {
    probe.font = `${weight} 64px "${cssFamily}", ${fb}`;
    const m = probe.measureText(grapheme);
    return [m.width, m.actualBoundingBoxLeft, m.actualBoundingBoxRight, m.actualBoundingBoxAscent, m.actualBoundingBoxDescent]
      .map((v) => Math.round((v || 0) * 10)).join(',');
  };
  const probes = ['monospace', 'serif', '"Gveret Levin"', '"Amatic SC"', '"Gloria Hallelujah"'];
  const sigs = probes.map(sig);
  const has = sigs.every((s) => s === sigs[0]);
  measureCache.set(key, has);
  return has;
}

/**
 * The face that will draw `grapheme` when `family` is selected: the catalog
 * entry itself if it covers the grapheme's script, else fallbackFor(script).
 * Digits/punctuation/spaces stay in the selected face. For non-catalog families
 * the glyph is tested with fontHasGlyph. Returns a catalog entry or
 * { key: null, family } for a custom family.
 */
export function fontForGrapheme(grapheme, family) {
  const primary = catalogByFamily(family);
  const script = scriptOf(grapheme);
  if (script === 'common' || script === 'digit') return primary || { key: null, family };
  if (primary) return primary.scripts.includes(script) ? primary : (fallbackFor(script) || primary);
  if (fontHasGlyph(firstFamily(family), grapheme)) return { key: null, family };
  return fallbackFor(script) || { key: null, family };
}
const faceFor = (g, fontCss) => {
  const e = fontForGrapheme(g, fontCss.family);
  return e.key && e.family !== fontCss.family ? { weight: e.weight, family: e.family } : fontCss;
};
// Visual-order items for one line with the face each grapheme is drawn in.
function lineItems(line, fontCss, direction) {
  return visualOrder(line, { direction }).items.map((it) => ({
    glyph: it.glyph, rtl: it.rtl, space: !it.g.trim(), face: faceFor(it.g, fontCss),
  }));
}

const DEFAULT_SIDE_MARGIN_PCT = 4; // each side, across the 384-px width
const MEASURE_PX = 96;             // font size of the cached measuring pass
const TRIM_SLACK_PX = 12;          // blank kept around ink with trim:true (room for weight/jitter)

const makeCanvas = (w, h) => {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
};
const ctx2d = (c) => c.getContext('2d', { willReadFrequently: true });
const whiteCanvas = (w, h) => {
  const c = makeCanvas(w, h);
  const x = ctx2d(c);
  x.fillStyle = '#fff';
  x.fillRect(0, 0, c.width, c.height);
  return c;
};

// Ink test on RGBA bytes with integer luminance (×1000, exactly the old
// 0.299/0.587/0.114 weights, so results match the float version bit-for-bit):
// transparent = paper.
const isInk = (d, i, thr1000) => d[i + 3] >= 128 && d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114 < thr1000;

/** 1 byte per pixel ink mask of an ImageData-like {data,width,height}. */
function inkMask(data, n, threshold = 128) {
  const thr = threshold * 1000;
  const m = new Uint8Array(n);
  for (let p = 0, i = 0; p < n; p++, i += 4) m[p] = isInk(data, i, thr) ? 1 : 0;
  return m;
}

/**
 * Bounding box of the ink on a canvas (alpha ≥ 50% and luminance < threshold).
 * Returns { x, y, w, h } (integer px, inclusive-exclusive) or null when blank.
 */
export function inkBBox(canvas, threshold = 128) {
  const w = canvas.width, h = canvas.height;
  const d = ctx2d(canvas).getImageData(0, 0, w, h).data;
  const thr = threshold * 1000;
  let x0 = w, x1 = -1, y0 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    let i = y * w * 4;
    let rowMin = -1, rowMax = -1;
    for (let x = 0; x < w; x++, i += 4) {
      if (isInk(d, i, thr)) { if (rowMin < 0) rowMin = x; rowMax = x; }
    }
    if (rowMin >= 0) {
      if (y0 < 0) y0 = y;
      y1 = y;
      if (rowMin < x0) x0 = rowMin;
      if (rowMax > x1) x1 = rowMax;
    }
  }
  if (y0 < 0) return null;
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// ---------- text measuring (cached) ----------
// Per line+font: the ink box relative to the pen origin (left, baseline), in em
// units, from one render at MEASURE_PX. Cleared when web fonts finish loading
// (otherwise we'd keep the fallback font's metrics).
const measureCache = new Map();
if (typeof document !== 'undefined' && document.fonts?.addEventListener) {
  document.fonts.addEventListener('loadingdone', () => measureCache.clear());
}

// Sub-pixel stroke offset of whatever `drawOutline(ctx, lineWidth)` strokes
// (the same glyph outlines that were just filled on `c`).
//   delta > 0: thicken — add an anti-aliased band of `delta` px around the fill.
//   delta < 0: thin — subtract the band, but only within ~|delta|+1.5 px of real
//              background (distance-transform gate), so overlapping contours
//              inside a glyph never get carved.
// Anti-aliasing gives each edge sub-pixel placement, so the average stroke
// width tracks the target closely even for thin strokes.
function offsetOutline(c, drawOutline, delta) {
  if (!delta) return;
  const x = ctx2d(c);
  if (delta > 0) {
    x.save();
    x.lineJoin = 'round'; x.lineCap = 'round'; x.strokeStyle = '#000';
    drawOutline(x, 2 * delta);
    x.restore();
    return;
  }
  const d = -delta;
  const bb = inkBBox(c);
  if (!bb) return;
  const rx = Math.max(0, bb.x - 2), ry = Math.max(0, bb.y - 2);
  const rw = Math.min(c.width, bb.x + bb.w + 2) - rx, rh = Math.min(c.height, bb.y + bb.h + 2) - ry;
  const A = x.getImageData(rx, ry, rw, rh);
  const a = A.data;
  const n = rw * rh;
  const m = new Uint8Array(n);
  for (let p = 0, i = 3; p < n; p++, i += 4) m[p] = a[i] >= 128 ? 1 : 0;
  const din = sqEdt(m, rw, rh, 0);
  const band = makeCanvas(c.width, c.height);
  const bx = ctx2d(band);
  bx.lineJoin = 'round'; bx.lineCap = 'round'; bx.strokeStyle = '#000';
  drawOutline(bx, 2 * d);
  const b = bx.getImageData(rx, ry, rw, rh).data;
  const gate = (d + 1.5) * (d + 1.5);
  for (let p = 0, i = 3; p < n; p++, i += 4) {
    if (a[i] && b[i] && din[p] <= gate) a[i] = Math.round(a[i] * (1 - b[i] / 255));
  }
  x.putImageData(A, rx, ry);
}

// Render one line at `px` onto a scratch canvas and crop its ink. Returns
// { canvas (cropped ink, black on transparent), left, top } where left/top are
// the crop's offset from the pen origin (left edge of text, alphabetic
// baseline), or null for an all-blank line.
// The line is laid out in bidi VISUAL order (src/bidi.js) as runs of graphemes
// sharing a face (per-grapheme font fallback); each run is drawn wrapped in
// LRO…PDF so the browser doesn't re-apply bidi to it. Runs keep kerning.
// fontCss = { weight, family } — the CSS shorthand needs weight BEFORE size.
// `em` (optional): this line's ink box from the measuring pass, used to size a
// tight scratch canvas. If the ink touches the scratch edge we redo it generously.
// `delta`: stroke offset in px per side (see offsetOutline).
function rasterLine(line, fontCss, px, em = null, delta = 0, direction = 'auto') {
  const items = lineItems(line, fontCss, direction);
  const runs = [];
  for (const it of items) {
    const f = `${it.face.weight} ${px}px ${it.face.family}`;
    const last = runs[runs.length - 1];
    if (last && last.font === f) last.text += it.glyph; else runs.push({ font: f, text: it.glyph });
  }
  const grow = Math.ceil(Math.max(0, delta)) + 1;
  const paint = (ox, oy) => (k, lw = 0) => {
    k.textAlign = 'left'; k.textBaseline = 'alphabetic'; k.fillStyle = '#000';
    let x = ox;
    for (const r of runs) {
      k.font = r.font;
      const t = `\u202D${r.text}\u202C`;
      if (lw) { k.lineWidth = lw; k.strokeText(t, x, oy); } else k.fillText(t, x, oy);
      x += k.measureText(t).width;
    }
    return x - ox;
  };
  const render = (c, ox, oy) => {
    const p = paint(ox, oy);
    p(ctx2d(c));
    offsetOutline(c, p, delta);
  };
  if (em) {
    const mg = Math.ceil(px * 0.06) + 4 + grow;
    const ox = mg - Math.floor(em.l * px), oy = mg - Math.floor(em.t * px);
    const c = makeCanvas(Math.ceil(em.w * px) + 2 * mg + 2, Math.ceil(em.h * px) + 2 * mg + 2);
    render(c, ox, oy);
    const bb = inkBBox(c);
    if (bb && bb.x > 0 && bb.y > 0 && bb.x + bb.w < c.width && bb.y + bb.h < c.height) {
      const crop = makeCanvas(bb.w, bb.h);
      ctx2d(crop).drawImage(c, bb.x, bb.y, bb.w, bb.h, 0, 0, bb.w, bb.h);
      return { canvas: crop, left: bb.x - ox, top: bb.y - oy };
    }
  }
  const adv = paint(0, 0)(ctx2d(makeCanvas(1, 1)), -1) || px; // measure only (draws off-canvas)
  const padX = Math.ceil(px * 0.75 + 4) + grow, padTop = Math.ceil(px * 1.6 + 4) + grow, padBot = Math.ceil(px * 0.9 + 4) + grow;
  const c = makeCanvas(Math.ceil(adv) + 2 * padX, padTop + padBot);
  render(c, padX, padTop);
  const bb = inkBBox(c);
  if (!bb) return null;
  const crop = makeCanvas(bb.w, bb.h);
  ctx2d(crop).drawImage(c, bb.x, bb.y, bb.w, bb.h, 0, 0, bb.w, bb.h);
  return { canvas: crop, left: bb.x - padX, top: bb.y - padTop };
}

function measureLine(line, fontCss, direction = 'auto') {
  const key = `${fontCss.weight}|${fontCss.family}|${direction}\u0000${line}`;
  let m = measureCache.get(key);
  if (m !== undefined) return m;
  const r = rasterLine(line, fontCss, MEASURE_PX, null, 0, direction);
  m = r ? { l: r.left / MEASURE_PX, t: r.top / MEASURE_PX, w: r.canvas.width / MEASURE_PX, h: r.canvas.height / MEASURE_PX } : null;
  if (measureCache.size > 600) measureCache.delete(measureCache.keys().next().value);
  measureCache.set(key, m);
  return m;
}

// The font's stroke response, measured on the real glyphs through the SAME
// pipeline as the render (per-glyph layout, plus edge roughening when
// `roughness` > 0) and cached:
//   w0r   natural average stroke width / font size (measureStrokeWidth 'area')
//   k     how much that width actually changes per px of outline offset (both
//         sides) for THIS requested change: width(δ) ≈ w0 + 2·k·δ — measured at
//         the exact offset that will be used, near the size actually rendered
//         (16 px buckets), which absorbs anti-aliasing, joins, stroke ends,
//         filling counters and the roughening, so strokePct lands on target.
function fontStrokeModel(fontCss, px = 300, strokePct = 100, minStrokePx = 3, roughness = 0) {
  const REF = Math.max(32, Math.min(400, Math.round(px / 16) * 16));
  const key = `${fontCss.weight}|${fontCss.family}\u0000\u0001stroke${REF}|${Math.round(strokePct)}|${minStrokePx}|${roughness}`;
  let v = measureCache.get(key);
  if (v !== undefined) return v;
  const TXT = '1 2 3 4 7 E O V A';
  const widthAt = (delta) => {
    const r = rasterLineGlyphs(TXT, fontCss, REF, { seed: 1, delta, scatter: 0, variation: 0, direction: 'ltr' });
    if (!r) return 0;
    const c = roughness > 0 ? cropInk(roughenInk(r.canvas, { seed: 1, roughness, strokePx: REF * 0.13 })) : r.canvas;
    return c ? measureStrokeWidth(c) : 0;
  };
  v = { w0r: 0, k: 1 };
  const w0 = widthAt(0);
  if (w0 > 0) {
    v.w0r = w0 / REF;
    const need = Math.max(minStrokePx * (REF / px), (w0 * strokePct) / 100) - w0;
    if (Math.abs(need) > 0.2) {
      const kk = (widthAt(need / 2) - w0) / need;
      v.k = Number.isFinite(kk) ? Math.min(1.6, Math.max(0.4, kk)) : 1;
    }
  }
  measureCache.set(key, v);
  return v;
}

// Em-unit extent of a multi-line block (baselines `lineSpacing` em apart, each
// line centred on its own ink). Returns { w, h } or null if no ink at all.
function blockEm(lines, fontCss, lineSpacing, direction = 'auto') {
  let w = 0, top = Infinity, bot = -Infinity;
  lines.forEach((l, i) => {
    const m = l.trim() ? measureLine(l, fontCss, direction) : null;
    if (!m) return;
    w = Math.max(w, m.w);
    top = Math.min(top, i * lineSpacing + m.t);
    bot = Math.max(bot, i * lineSpacing + m.t + m.h);
  });
  return w > 0 ? { w, h: bot - top } : null;
}

// ---------- per-glyph layout (Sharpie style, and any style with scatter) ----------
// One grapheme drawn alone, rotated `rot` about its centre (advance/2, ~mid
// cap height), scaled (sc·sx, sc), with the stroke offset applied. Returns the
// cropped ink and where the glyph centre sits inside the crop.
function renderGlyph(glyph, face, px, rot, sc, sx, delta) {
  const font = `${face.weight} ${px}px ${face.family}`;
  const probe = ctx2d(makeCanvas(1, 1));
  probe.font = font;
  const adv = probe.measureText(glyph).width;
  const mid = px * 0.35;
  const grow = Math.ceil(Math.max(0, delta)) + 2;
  const w = Math.ceil(adv * 1.4 + px * 1.0) + 2 * grow, h = Math.ceil(px * 2.2) + 2 * grow;
  const cx = w / 2, cy = h / 2;
  const c = makeCanvas(w, h);
  const paint = (x, lw = 0) => {
    x.save();
    x.font = font; x.fillStyle = '#000'; x.textAlign = 'center'; x.textBaseline = 'alphabetic';
    x.translate(cx, cy);
    x.rotate(rot);
    x.scale(sc * sx, sc);
    const t = `\u202D${glyph}\u202C`;
    if (lw) { x.lineWidth = lw / sc; x.strokeText(t, 0, mid); } else x.fillText(t, 0, mid);
    x.restore();
  };
  paint(ctx2d(c));
  offsetOutline(c, paint, delta);
  const bb = inkBBox(c);
  if (!bb) return { canvas: null, cx: 0, cy: 0, adv };
  const crop = makeCanvas(bb.w, bb.h);
  ctx2d(crop).drawImage(c, bb.x, bb.y, bb.w, bb.h, 0, 0, bb.w, bb.h);
  return { canvas: crop, cx: cx - bb.x, cy: cy - bb.y, adv, prof: rowProfile(crop) };
}

// Per row: leftmost and rightmost ink column (-1 = empty row).
function rowProfile(canvas) {
  const w = canvas.width, h = canvas.height;
  const d = ctx2d(canvas).getImageData(0, 0, w, h).data;
  const L = new Int16Array(h).fill(-1), R = new Int16Array(h).fill(-1);
  for (let y = 0; y < h; y++) {
    for (let x = 0, i = y * w * 4; x < w; x++, i += 4) {
      if (isInk(d, i, 128000)) { if (L[y] < 0) L[y] = x; R[y] = x; }
    }
  }
  return { L, R };
}

// Visible air between two placed glyphs (a left of b, final pixel coords):
// the smallest horizontal distance from a's ink to b's ink over rows that are
// within `tol` px of each other. Falls back to the box gap when no ink rows
// come that close (e.g. a small high mark next to a low one).
function inkGap(a, b, tol) {
  let best = Infinity;
  const ha = a.g.canvas.height, hb = b.g.canvas.height;
  for (let ya = 0; ya < ha; ya++) {
    const ra = a.g.prof.R[ya];
    if (ra < 0) continue;
    const Y = a.top + ya;
    const right = a.left + ra;
    for (let yb = Math.max(0, Y - tol - b.top); yb <= Math.min(hb - 1, Y + tol - b.top); yb++) {
      const lb = b.g.prof.L[yb];
      if (lb < 0) continue;
      const gap = b.left + lb - right - 1;
      if (gap < best) best = gap;
    }
  }
  return Number.isFinite(best) ? best : b.left - (a.left + a.g.canvas.width);
}

/**
 * Lay out one line glyph by glyph, in bidi visual order, with:
 *   variation (0..1)  glyph SHAPE variety: size ±6%, width ±4% (Sharpie)
 *   scatter (0..100)  glyph PLACEMENT: baseline wander ±2.5% of cap height,
 *                     x ±1.5%, rotation ±1.5° at 25 (×4 at 100), 60% of it a
 *                     slow drift along the line (a hand, not noise), plus a
 *                     whole-line tilt of ~0.08°·scatter (≤ 4°).
 *   0/0 = perfectly aligned glyphs.
 * After scattering, each gap inside a word is set by the nearest ink of the
 * two neighbours: at least 0.03 em + 1 px (letters never touch) and at most
 * ~0.25 em (no holes beside overhanging letters). Words keep a 0.3 em gap.
 * Deterministic per seed. Returns { canvas, left, top } like rasterLine.
 */
function rasterLineGlyphs(line, fontCss, px, { seed = 1, delta = 0, variation = 1, scatter = 25, direction = 'auto', tiltDeg = null } = {}) {
  const items = lineItems(line, fontCss, direction);
  const rand = mulberry32(seed >>> 0 || 1);
  const noise = valueNoise((seed ^ 0x2545f491) | 0);
  const s = Math.max(0, Math.min(100, scatter)) / 25;
  const v = Math.max(0, Math.min(1, variation));
  const capH = px * 0.7;
  const tiltSign = rand() < 0.5 ? -1 : 1;
  // tiltDeg (explicit, 0–10°): whole-line angle, ±25% per slip, random up/down.
  // null = legacy: derived from scatter (≈0.08°·scatter, ≤ 4°).
  const tiltMag = tiltDeg != null && Number.isFinite(Number(tiltDeg))
    ? Math.max(0, Math.min(10, Number(tiltDeg)))
    : Math.min(4, 0.08 * Math.max(0, Math.min(100, scatter)));
  const tilt = (tiltSign * tiltMag * (0.75 + 0.5 * rand()) * Math.PI) / 180;
  const mid = px * 0.35;
  const probe = ctx2d(makeCanvas(1, 1));
  const placed = [];
  let pen = 0, gi = 0, afterSpace = false;
  for (const it of items) {
    probe.font = `${it.face.weight} ${px}px ${it.face.family}`;
    const adv = probe.measureText(it.glyph).width;
    if (it.space) { pen += adv; afterSpace = placed.length > 0; continue; }
    const drift = (k) => (noise(gi * 0.35 + 0.5, k * 7.3) - 0.5) * 2; // slow, correlated along the line
    const jit = () => (rand() - 0.5) * 2;                              // per glyph
    const sc = 1 + (rand() - 0.5) * 0.12 * v;
    const sx = 1 + (rand() - 0.5) * 0.08 * v;
    const dy = s * capH * 0.025 * (0.6 * drift(1) + 0.4 * jit());
    const dx = s * capH * 0.015 * (0.4 * drift(2) + 0.6 * jit());
    const rot = (s * 1.5 * (0.5 * drift(3) + 0.5 * jit()) * Math.PI) / 180;
    const g = renderGlyph(it.glyph, it.face, px, rot + tilt, sc, sx, delta);
    if (g.canvas) { placed.push({ g, x: pen + adv / 2 + dx, y: -mid + dy, afterSpace }); afterSpace = false; }
    pen += adv;
    gi++;
  }
  if (!placed.length) return null;
  // Spacing. Positions so far follow the font's advances, which says little
  // about where the ink is: some faces (Gveret Levin's ת and ל) overhang their
  // advance by 2-3x. Within a word, set each gap by the nearest INK of the two
  // neighbours: at least minGap (never touching), at most maxGap (no holes in
  // the word; real-print feedback 2026-12-17: gaps of ~0.6 em beside ת/ל looked
  // fake). Across a space, keep a visible word gap by ink box as before
  // (slanted hands overhang into it).
  const cs = Math.cos(tilt), sn = Math.sin(tilt);
  const setPos = (p) => {
    const X = p.x * cs - p.y * sn, Y = p.x * sn + p.y * cs;
    p.left = Math.round(X - p.g.cx); p.top = Math.round(Y - p.g.cy);
  };
  const shiftFrom = (i, d) => { for (let j = i; j < placed.length; j++) { placed[j].x += d; setPos(placed[j]); } };
  const minGap = px * 0.03 + 1, wordGap = px * 0.3, tol = Math.max(2, Math.round(px * 0.1));
  for (const p of placed) setPos(p);
  for (let i = 1; i < placed.length; i++) {
    const a = placed[i - 1], b = placed[i];
    if (b.afterSpace) {
      const need = a.left + a.g.canvas.width + wordGap - b.left;
      if (need > 0) shiftFrom(i, need / cs);
      continue;
    }
    const maxGap = px * (0.22 + 0.06 * rand()); // a hand isn't perfectly even
    for (let k = 0; k < 3; k++) { // moving along a tilted line shifts rows a little: re-measure
      const g = inkGap(a, b, tol);
      const want = Math.min(maxGap, Math.max(minGap, g));
      if (Math.abs(want - g) < 1) break;
      shiftFrom(i, (want - g) / cs);
    }
    // Pulling in must not run into the glyph before `a` (e.g. past a small י).
    if (i >= 2 && !placed[i - 1].afterSpace) {
      const g2 = inkGap(placed[i - 2], b, tol);
      if (g2 < minGap) shiftFrom(i, (minGap - g2) / cs);
    }
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of placed) {
    minX = Math.min(minX, p.left); minY = Math.min(minY, p.top);
    maxX = Math.max(maxX, p.left + p.g.canvas.width); maxY = Math.max(maxY, p.top + p.g.canvas.height);
  }
  const c = makeCanvas(maxX - minX, maxY - minY);
  const x = ctx2d(c);
  for (const p of placed) x.drawImage(p.g.canvas, p.left - minX, p.top - minY);
  return { canvas: c, left: minX, top: minY };
}

// Seeded smooth 2-D value noise in [0,1).
function valueNoise(seed) {
  const h = (ix, iy) => {
    let t = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(seed | 0, 2246822519);
    t = Math.imul(t ^ (t >>> 13), 1274126177);
    return ((t ^ (t >>> 16)) >>> 0) / 4294967296;
  };
  return (x, y) => {
    const ix = Math.floor(x), iy = Math.floor(y);
    let fx = x - ix, fy = y - iy;
    fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
    const a = h(ix, iy), b = h(ix + 1, iy), c = h(ix, iy + 1), d = h(ix + 1, iy + 1);
    return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
  };
}

/**
 * Felt-tip edge: soften the ink (2× 3×3 box blur of coverage) and re-threshold
 * against smooth seeded noise, so edges wobble by ~1 px like ink soaking into
 * paper, while fills stay solid. `strokePx` ≈ typical stroke width (sets the
 * noise scale). `roughness` 0..1. Returns a NEW black-on-transparent canvas
 * with a 4 px margin (crop with cropInk afterwards).
 */
export function roughenInk(src, { seed = 1, roughness = 0.5, strokePx = 24 } = {}) {
  const M = 4;
  const w = src.width + 2 * M, h = src.height + 2 * M;
  const c = makeCanvas(w, h);
  const x = ctx2d(c);
  x.drawImage(src, M, M);
  if (roughness <= 0) return c;
  const img = x.getImageData(0, 0, w, h);
  const d = img.data;
  let a = new Float32Array(w * h);
  const thr = 128 * 1000;
  for (let p = 0, i = 0; p < w * h; p++, i += 4) a[p] = isInk(d, i, thr) ? 1 : 0;
  let b = new Float32Array(w * h);
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < h; y++) { // horizontal
      const r = y * w;
      for (let xx = 0; xx < w; xx++) b[r + xx] = (a[r + xx] + (xx > 0 ? a[r + xx - 1] : 0) + (xx < w - 1 ? a[r + xx + 1] : 0)) / 3;
    }
    for (let y = 0; y < h; y++) { // vertical
      const r = y * w;
      for (let xx = 0; xx < w; xx++) a[r + xx] = (b[r + xx] + (y > 0 ? b[r + xx - w] : 0) + (y < h - 1 ? b[r + xx + w] : 0)) / 3;
    }
  }
  const n1 = valueNoise(seed), n2 = valueNoise(seed ^ 0x5bd1e995);
  const s1 = 1 / Math.max(5, strokePx * 0.45), s2 = 1 / Math.max(2.5, strokePx * 0.15);
  const amp = 0.32 * Math.min(1, Math.max(0, roughness));
  for (let y = 0, p = 0; y < h; y++) {
    for (let xx = 0; xx < w; xx++, p++) {
      const v = a[p];
      let on = 0;
      if (v >= 0.99) on = 1;
      else if (v > 0.01) on = v >= 0.5 + amp * ((n1(xx * s1, y * s1) - 0.5) * 1.4 + (n2(xx * s2, y * s2) - 0.5) * 0.6) ? 1 : 0;
      const i = p * 4;
      d[i] = d[i + 1] = d[i + 2] = 0; d[i + 3] = on ? 255 : 0;
    }
  }
  x.putImageData(img, 0, 0);
  return c;
}

// ---------- stroke width control ----------
// Exact squared Euclidean distance transform (Felzenszwalb–Huttenlocher), in
// place on a Float64Array grid: 0 at "source" pixels, INF elsewhere.
const EDT_INF = 1e20;
function edt1d(f, n, d, v, z) {
  let k = 0;
  v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) { k--; s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
    k++; v[k] = q; z[k] = s; z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    d[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
  }
}
/** Squared distance from every pixel to the nearest pixel with mask[p] === target. */
function sqEdt(mask, w, h, target) {
  const g = new Float64Array(w * h);
  for (let p = 0; p < w * h; p++) g[p] = mask[p] === target ? 0 : EDT_INF;
  const n = Math.max(w, h);
  const f = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = g[y * w + x];
    edt1d(f, h, d, v, z);
    for (let y = 0; y < h; y++) g[y * w + x] = d[y];
  }
  for (let y = 0; y < h; y++) {
    const r = y * w;
    for (let x = 0; x < w; x++) f[x] = g[r + x];
    edt1d(f, w, d, v, z);
    for (let x = 0; x < w; x++) g[r + x] = d[x];
  }
  return g;
}
// Ink mask with a blank border of `pad` px (so ink touching the canvas edge
// still has background around it).
function paddedMask(canvas, pad) {
  const w0 = canvas.width, h0 = canvas.height;
  const d = ctx2d(canvas).getImageData(0, 0, w0, h0).data;
  const w = w0 + 2 * pad, h = h0 + 2 * pad;
  const m = new Uint8Array(w * h);
  const thr = 128 * 1000;
  for (let y = 0; y < h0; y++) {
    for (let x = 0, i = y * w0 * 4; x < w0; x++, i += 4) if (isInk(d, i, thr)) m[(y + pad) * w + x + pad] = 1;
  }
  return { m, w, h };
}
// Median stroke width from the distance-transform ridge: the inner distance at
// local maxima (≈ stroke centre line) is ≈ half the stroke width.
function strokeWidthFromMask(m, w, h) {
  const din = sqEdt(m, w, h, 0);
  const vals = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const p = y * w + x;
      if (!m[p]) continue;
      const c = din[p];
      if (c < 1) continue;
      if (c >= din[p - 1] && c >= din[p + 1] && c >= din[p - w] && c >= din[p + w] &&
          c >= din[p - w - 1] && c >= din[p - w + 1] && c >= din[p + w - 1] && c >= din[p + w + 1]) vals.push(Math.sqrt(c));
    }
  }
  if (!vals.length) return { width: 0, din };
  vals.sort((a, b) => a - b);
  const r = vals[vals.length >> 1];
  return { width: Math.max(1, 2 * r - 0.5), din };
}

/**
 * Stroke width (px) of the ink on a canvas, 0 if blank. For tests / UI.
 *   method 'area' (default): 2·area / boundary length — sub-pixel, averages over
 *     every stroke (diagonals read a bit thin, but equally so before/after, so
 *     ratios are exact enough).
 *   method 'ridge': median distance-transform ridge × 2 (what renderText uses at
 *     300 px to learn each font's natural stroke).
 */
export function measureStrokeWidth(canvas, { method = 'area' } = {}) {
  const { m, w, h } = paddedMask(canvas, 2);
  if (method === 'ridge') return strokeWidthFromMask(m, w, h).width;
  let area = 0, edges = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1, p = y * w + 1; x < w - 1; x++, p++) {
      if (!m[p]) continue;
      area++;
      edges += (m[p - 1] ? 0 : 1) + (m[p + 1] ? 0 : 1) + (m[p - w] ? 0 : 1) + (m[p + w] ? 0 : 1);
    }
  }
  return edges ? (2 * area) / edges : 0;
}

/**
 * Thin/thicken ink to `strokePct`% of its own measured median stroke width
 * (100 = unchanged, range 50–140), never thinner than `minStrokePx`. Works on
 * any canvas (black on transparent or on white); returns a NEW black-on-
 * transparent canvas with a margin (crop with cropInk), or the input if no
 * change is needed. Because it measures the real stroke, the result is the
 * same on 384 and 576 px heads and at any size.
 */
export function applyStrokePct(src, strokePct = 100, { minStrokePx = 3 } = {}) {
  const pct = Math.min(140, Math.max(50, Number(strokePct) || 100));
  if (Math.abs(pct - 100) < 0.5) return src;
  const base = paddedMask(src, 2);
  const { width: W0, din } = strokeWidthFromMask(base.m, base.w, base.h);
  if (!W0) return src;
  const target = Math.max(minStrokePx, (W0 * pct) / 100);
  const delta = (W0 - target) / 2; // >0 erode, <0 dilate (px per side)
  if (Math.abs(delta) < 0.5) return src;
  let m, w, h;
  if (delta > 0) {
    ({ w, h } = base);
    m = new Uint8Array(w * h);
    const t = (delta + 0.5) * (delta + 0.5);
    for (let p = 0; p < w * h; p++) m[p] = base.m[p] && din[p] > t ? 1 : 0;
  } else {
    const grow = -delta;
    const big = paddedMask(src, Math.ceil(grow) + 3);
    ({ w, h } = big);
    const dout = sqEdt(big.m, w, h, 1);
    const t = (grow + 0.5) * (grow + 0.5);
    m = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) m[p] = big.m[p] || dout[p] <= t ? 1 : 0;
  }
  const c = makeCanvas(w, h);
  const x = ctx2d(c);
  const img = x.createImageData(w, h);
  const d = img.data;
  for (let p = 0, i = 0; p < w * h; p++, i += 4) if (m[p]) { d[i] = d[i + 1] = d[i + 2] = 0; d[i + 3] = 255; }
  x.putImageData(img, 0, 0);
  return c;
}

/** Crop a canvas to its ink box (null if blank). */
export function cropInk(src) {
  const bb = inkBBox(src);
  if (!bb) return null;
  const c = makeCanvas(bb.w, bb.h);
  ctx2d(c).drawImage(src, bb.x, bb.y, bb.w, bb.h, 0, 0, bb.w, bb.h);
  return c;
}

// Build the tightly-cropped ink block at font size `px`: each line rendered at
// full resolution, cropped to its own ink, centred horizontally on the block;
// lines keep their natural baseline pitch. Black on transparent.
// lo = { glyphs, seed, delta, variation, scatter, direction }: glyphs=true ->
// per-glyph layout (rasterLineGlyphs), else run layout (rasterLine).
function buildBlock(lines, fontCss, px, lineSpacing, lo = {}) {
  const parts = [];
  lines.forEach((l, i) => {
    let r = null;
    if (l.trim()) {
      r = lo.glyphs
        ? rasterLineGlyphs(l, fontCss, px, { ...lo, seed: ((lo.seed ?? 1) ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0 })
        : rasterLine(l, fontCss, px, measureLine(l, fontCss, lo.direction), lo.delta || 0, lo.direction);
    }
    if (r) parts.push({ r, top: Math.round(i * lineSpacing * px + r.top) });
  });
  if (!parts.length) return null;
  const bw = Math.max(...parts.map((p) => p.r.canvas.width));
  const top = Math.min(...parts.map((p) => p.top));
  const bh = Math.max(...parts.map((p) => p.top + p.r.canvas.height)) - top;
  const c = makeCanvas(bw, bh);
  const x = ctx2d(c);
  for (const p of parts) x.drawImage(p.r.canvas, Math.round((bw - p.r.canvas.width) / 2), p.top - top);
  return c;
}

/**
 * Place an ink block (cropped, unrotated, black on transparent) into a new white
 * W×L canvas, centred; rotate=true turns it −90° (text runs down the paper,
 * read by turning the slip). Integer-only transforms: no resampling blur,
 * centre error ≤ 0.5 px.
 */
export function placeInkBlock(block, W, L, rotate) {
  const out = whiteCanvas(W, L);
  const x = ctx2d(out);
  if (rotate) {
    const x0 = Math.round((W - block.height) / 2);
    const y0 = Math.round((L - block.width) / 2);
    x.setTransform(0, -1, 1, 0, x0, y0 + block.width); // (u,v) -> (x0+v, y0+bw−u)
    x.drawImage(block, 0, 0);
    x.setTransform(1, 0, 0, 1, 0, 0);
  } else {
    x.drawImage(block, Math.round((W - block.width) / 2), Math.round((L - block.height) / 2));
  }
  return out;
}

/** Ink extent across the paper as % of width: clamp to 20–92, default 58. */
export const DEFAULT_SIZE_PCT = 30;
export const clampSizePct = (v) => Math.min(92, Math.max(20, Number.isFinite(+v) && v !== null && v !== '' ? +v : DEFAULT_SIZE_PCT));

/**
 * Shared fit + placement for any "ink block at scale s" builder (text and
 * handwriting). `build(s)` returns a cropped black-on-transparent block or null;
 * `est` is the block size at s=1 ({w,h}, may be approximate); `fixedPx` is
 * ink that doesn't scale (e.g. pen width). Iterates until the real ink hits
 * the budget (±1%) without overflowing, then places it on the page.
 */
export function fitAndPlace(build, est, W, opts = {}) {
  const {
    orientation = 'fill', paddingPct = 10, fitLengthPx = 0, trim = false, trimSlackPx = TRIM_SLACK_PX,
    minScale = 0, maxScale = Infinity, fixedPx = 0,
  } = opts;
  const fill = orientation !== 'upright';
  const pad = Math.min(0.45, Math.max(0, paddingPct / 100));
  const fitLen = fitLengthPx > 0 ? Math.round(fitLengthPx) : 0;
  const usableLen = fitLen * (1 - 2 * pad);
  const crossBudget = W * (opts.crossFrac ?? clampSizePct(opts.sizePct) / 100);
  const ratio = (b) => {
    const across = fill ? b.h : b.w, along = fill ? b.w : b.h;
    let k = (crossBudget - fixedPx) / Math.max(1e-6, across - fixedPx);
    if (fitLen) k = Math.min(k, (usableLen - fixedPx) / Math.max(1e-6, along - fixedPx));
    return k;
  };
  const clampS = (s) => Math.max(minScale, Math.min(maxScale, s));
  let s = clampS(ratio({ w: est.w + fixedPx, h: est.h + fixedPx }));
  let block = build(s);
  for (let iter = 0; iter < 7 && block; iter++) {
    const k = ratio({ w: block.width, h: block.height });
    const across = fill ? block.height : block.width;
    const overflow = k < 1 - 0.5 / Math.max(across, 1);
    if (!overflow && k <= 1.01) break;          // within budget and ≥ ~99% of it
    // (layout isn't perfectly linear in size — re-spacing, rounding — so later
    // overflow corrections undershoot a little more each time)
    const ns = clampS(s * k * (overflow ? 0.997 - 0.002 * iter : 0.999));
    if (Math.abs(ns - s) < 1e-3) break;
    s = ns;
    block = build(s);
  }
  if (!block) return whiteCanvas(W, fitLen || (trim ? 2 * trimSlackPx : 8));
  const alongInk = fill ? block.width : block.height;
  let L;
  if (fitLen) L = fitLen;
  else if (trim) L = alongInk + 2 * Math.max(0, Math.round(trimSlackPx));
  else L = Math.max(alongInk + 2, Math.round(alongInk / (1 - 2 * pad)));
  return placeInkBlock(block, W, L, fill);
}

function hashStr(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/**
 * Render `text` black-on-white, INK-centred on both axes, onto a canvas
 * `printWidth` px wide. Returns the canvas.
 *
 * orientation 'fill' (default): text rotated 90° so it runs DOWN the paper.
 * orientation 'upright': normal reading direction.
 * Options (old names kept):
 *   style ('sharpie') 'sharpie' = hand-written felt-tip look (per-glyph seeded
 *                     variation, tilt, soft irregular edges, solid fills);
 *                     'print' = clean typeset glyphs (the old look).
 *   sizePct (58)      ink extent ACROSS the paper as % of printWidth (20–92).
 *                     Legacy: if sizePct is absent but sideMarginPct/hMargin is
 *                     given, sizePct = 100 − 2×side margin.
 *   seed              variation seed (default: hash of text+font) — pass the same
 *                     seed for preview and print (default already guarantees it).
 *   scatter (0–100)   per-glyph PLACEMENT scatter ("hand-written note" alignment):
 *                     default 25 for 'sharpie' (very light), 0 for 'print'. At 25:
 *                     baseline ±2.5% of cap height, x ±1.5%, rotation ±1.5°, mostly a
 *                     slow drift along the line, plus a line tilt ≈ 0.08°×scatter
 *                     (≤ 4°); 100 = 4×. Neighbours never touch (re-spaced after).
 *                     Any scatter > 0 (or variation > 0) uses per-glyph layout.
 *   variation (0–1)   glyph SHAPE variety (size ±6%, width ±4%): default 1 for
 *                     'sharpie', 0 for 'print'. scatter 0 + variation 0 = aligned.
 *   direction ('auto') paragraph direction per line: 'auto' (first strong char),
 *                     'rtl' or 'ltr'. Text is laid out in bidi visual order
 *                     (Hebrew reads right-to-left, numbers stay LTR, brackets mirror).
 *                     Graphemes the font lacks (e.g. Hebrew in Gloria) are drawn in
 *                     fallbackFor(script) — Gveret Levin for Hebrew.
 *   roughness (0.5)   sharpie edge irregularity 0..1
 *   strokePct         stroke thickness as % of the font's natural stroke (50–140),
 *                     measured on the rendered ink, so it looks the same on 384/576
 *                     heads and at any sizePct. Default: the catalog entry's
 *                     defaultStrokePct when `font` is a catalog family, else 100.
 *   minStrokePx (3)   thinning never goes below this stroke width
 *   paddingPct (10)   blank at each end along the paper, % of the output length
 *                     (dynamic) or of fitLengthPx (fixed). Use 0 with trim/layout.js.
 *   font, fontWeight  (default '400' for sharpie, 'bold' for print — pass
 *                     FONT_CATALOG[i].weight), lineSpacing (1.2), maxFont (1200)
 *   fitLengthPx (0)   fixed output length; text grows until its ink fills the
 *                     usable length (fitLengthPx minus padding) or sizePct.
 *   trim (false)      dynamic only: output length = ink length + 2×trimSlackPx.
 *   trimSlackPx (12)
 */
export function renderText(text, printWidth, opts = {}) {
  const {
    orientation = 'fill', font = 'Arial, Helvetica, sans-serif', lineSpacing = 1.2,
    maxFont = 1200, style = 'sharpie', roughness = 0.5,
  } = opts;
  const sharpie = style !== 'print';
  const fontWeight = opts.fontWeight || (sharpie ? '400' : 'bold');
  const W = Math.round(printWidth);
  let sizePct = opts.sizePct;
  if (sizePct == null && (opts.sideMarginPct != null || opts.hMargin != null)) {
    const sidePct = opts.sideMarginPct ?? (opts.hMargin / W) * 100;
    sizePct = 100 - 2 * sidePct;
  }
  sizePct = clampSizePct(sizePct);
  const fontCss = { weight: fontWeight, family: font || 'Arial, Helvetica, sans-serif' };
  const src = (text || '').replace(/\r/g, '');
  const lines = src.split('\n');
  const scatter = Math.max(0, Math.min(100, Number(opts.scatter ?? (sharpie ? 25 : 0)) || 0));
  const variation = Math.max(0, Math.min(1, Number(opts.variation ?? (sharpie ? 1 : 0)) || 0));
  const direction = opts.direction || 'auto';
  const tiltDeg = opts.tiltDeg == null ? null : Number(opts.tiltDeg);
  const glyphs = sharpie || scatter > 0 || variation > 0 || tiltDeg > 0;
  const seed = (opts.seed ?? hashStr(`${src}|${fontCss.family}`)) >>> 0;

  const em = blockEm(lines, fontCss, lineSpacing, direction);
  if (!em) return fitAndPlace(() => null, { w: 1, h: 1 }, W, opts);
  const strokePct = Math.min(140, Math.max(50, Number(opts.strokePct ?? catalogByFamily(fontCss.family)?.defaultStrokePct ?? 100) || 100));
  const minStrokePx = opts.minStrokePx ?? 3;
  const build = (px) => {
    px = Math.max(4, Math.round(px * 4) / 4);
    // stroke offset per side, from the font's natural stroke at this size
    let delta = 0;
    if (Math.abs(strokePct - 100) >= 0.5) {
      const sm = fontStrokeModel(fontCss, px, strokePct, minStrokePx, sharpie ? roughness : 0);
      const w0 = sm.w0r * px;
      if (w0 > 0) {
        const need = Math.max(minStrokePx, (w0 * strokePct) / 100) - w0; // total width change
        delta = need / (2 * sm.k);
      }
      if (Math.abs(delta) < 0.05) delta = 0;
    }
    let b = buildBlock(lines, fontCss, px, lineSpacing, { glyphs, seed, delta, variation, scatter, direction, tiltDeg });
    if (b && sharpie && roughness > 0) b = cropInk(roughenInk(b, { seed, roughness, strokePx: px * 0.13 }));
    return b;
  };
  return fitAndPlace(build, em, W, { ...opts, sizePct, minScale: 4, maxScale: maxFont });
}

/**
 * Re-centre whatever ink is on `canvas` (text after effects, or a drawing).
 * Returns a NEW white canvas, same width:
 *   pageLenPx 0  -> length = ink length (tight crop along the paper)
 *   pageLenPx >0 -> exactly that length, ink centred in it
 * The ink is always centred across the width (±0.5 px).
 * fit: true scales the ink box (aspect kept) to fill width×(1−2·sideMarginPct)
 * and, if given, fitLenPx (else pageLenPx) along the paper — for drawings.
 */
export function centerInk(canvas, { pageLenPx = 0, sideMarginPct = DEFAULT_SIDE_MARGIN_PCT, fit = false, fitLenPx = 0 } = {}) {
  const W = canvas.width;
  const bb = inkBBox(canvas);
  if (!bb) return whiteCanvas(W, pageLenPx || canvas.height);
  let dw = bb.w, dh = bb.h;
  if (fit) {
    const side = Math.min(0.45, Math.max(0, sideMarginPct / 100));
    const alongMax = fitLenPx || pageLenPx || Infinity;
    const s = Math.min((W * (1 - 2 * side)) / bb.w, alongMax / bb.h);
    dw = Math.max(1, Math.round(bb.w * s));
    dh = Math.max(1, Math.round(bb.h * s));
  }
  const L = pageLenPx > 0 ? Math.round(pageLenPx) : dh;
  const out = whiteCanvas(W, L);
  const x = ctx2d(out);
  x.imageSmoothingEnabled = fit;
  x.imageSmoothingQuality = 'high';
  x.drawImage(canvas, bb.x, bb.y, bb.w, bb.h, Math.round((W - dw) / 2), Math.round((L - dh) / 2), dw, dh);
  return out;
}

/**
 * Add the blank rows from layout.js computePageMargins() around a content canvas.
 *   preview false (default): lead + content + trail = the raster to send
 *     (then send margins.feedDots of feed).
 *   preview true: top margin (incl. tear gap) + content + bottom margin = the
 *     slip the performer actually tears off — use this for the on-screen preview.
 */
export function composeSlip(content, margins, { preview = false } = {}) {
  const top = Math.max(0, Math.round(preview ? margins.topMarginPx : margins.leadBlankRows));
  const bot = Math.max(0, Math.round(preview ? margins.bottomMarginPx : margins.trailBlankRows));
  if (!top && !bot) return content;
  const out = whiteCanvas(content.width, content.height + top + bot);
  ctx2d(out).drawImage(content, 0, top);
  return out;
}

// Deterministic PRNG (mulberry32) so a given seed always yields the same
// speckle pattern — that's how the preview can exactly match the print.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Write a 0/1 mask back as opaque black/white pixels.
function putMask(c, mask, img) {
  const d = img.data;
  for (let p = 0, i = 0; p < mask.length; p++, i += 4) {
    const v = mask[p] ? 0 : 255;
    d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255;
  }
  ctx2d(c).putImageData(img, 0, 0);
  return c;
}
function readMask(srcCanvas) {
  const w = srcCanvas.width, h = srcCanvas.height;
  const img = ctx2d(srcCanvas).getImageData(0, 0, w, h);
  return { w, h, img, mask: inkMask(img.data, w * h) };
}

// "Faded ink" effect: make the strokes look written-a-while-ago rather than
// freshly printed. Since the printer is 1-bit (a dot is on or off, no grey), we
// fake fading by removing a fraction of the ink dots — more aggressively at
// stroke edges (so lines also thin out), lightly in the interior (so fills go
// patchy). `pct` 0..100 sets the intensity. Deterministic given `seed`.
// Returns a NEW canvas (binarised); the input is left untouched.
// Leave OFF for renderText style 'sharpie' — the stipple reads as "printed".
export function applyFaint(srcCanvas, pct, seed = 1) {
  const amt = Math.min(100, Math.max(0, pct)) / 100;
  if (amt <= 0) return srcCanvas;
  const { w, h, img, mask: ink } = readMask(srcCanvas);
  const out = new Uint8Array(ink); // erode from a snapshot so it doesn't cascade
  const rand = mulberry32(seed >>> 0 || 1);
  const pInside = 0.45 * amt; // overall thinning of fills
  const pEdge = 0.85 * amt;   // stronger erosion at edges -> thinner strokes
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = row + x;
      if (!ink[p]) continue;
      const edge = x === 0 || !ink[p - 1] || x === w - 1 || !ink[p + 1] || y === 0 || !ink[p - w] || y === h - 1 || !ink[p + w];
      if (rand() < (edge ? pEdge : pInside)) out[p] = 0;
    }
  }
  return putMask(makeCanvas(w, h), out, img);
}

// "Ink bleed / jitter": bend strokes with a gentle, LOW-frequency horizontal
// wave so straight vertical strokes look hand-drawn. `pct` 0..100 scales the
// max offset (~4 px at 100%). The offset is a sum of two slow sinusoids (period
// ≥ ~25 rows), so neighbouring rows differ by < 1 px: strokes curve, they never
// break into the row streaks the old random walk produced. Zero-mean, so the
// ink stays centred. Deterministic given `seed`; returns a NEW canvas.
// Not needed with renderText style 'sharpie' (it has its own variation).
export function applyJitter(srcCanvas, pct, seed = 1) {
  const amt = Math.min(100, Math.max(0, pct)) / 100;
  const maxOff = amt * 4;
  if (maxOff < 0.5) return srcCanvas;
  const w = srcCanvas.width, h = srcCanvas.height;
  const rand = mulberry32(seed >>> 0 || 1);
  const waves = [
    { k: (2 * Math.PI) / (70 + rand() * 90), ph: rand() * 6.283, a: 0.65 },
    { k: (2 * Math.PI) / (26 + rand() * 24), ph: rand() * 6.283, a: 0.35 },
  ];
  const offs = new Float64Array(h);
  let sum = 0;
  for (let y = 0; y < h; y++) {
    let o = 0;
    for (const wv of waves) o += wv.a * Math.sin(wv.k * y + wv.ph);
    offs[y] = o * maxOff; sum += offs[y];
  }
  const mean = sum / h;
  const lim = Math.ceil(maxOff);
  const src = new Uint32Array(ctx2d(srcCanvas).getImageData(0, 0, w, h).data.buffer);
  const c = makeCanvas(w, h);
  const img = ctx2d(c).createImageData(w, h);
  const dst = new Uint32Array(img.data.buffer);
  dst.fill(0xffffffff); // exposed strip stays white (byte order irrelevant: all 0xff)
  for (let y = 0; y < h; y++) {
    const o = Math.max(-lim, Math.min(lim, Math.round(offs[y] - mean)));
    const r = y * w;
    if (o >= 0) dst.set(src.subarray(r, r + w - o), r + o);
    else dst.set(src.subarray(r - o, r + w), r);
  }
  ctx2d(c).putImageData(img, 0, 0);
  return c;
}

// Adjust stroke thickness of whatever is drawn (the text "brush"): positive
// `steps` dilate the ink (thicker, marker-like), negative erode it (thinner,
// fine-pen). Each step is ~1px at the 384px print resolution. Returns a NEW
// canvas; binarizes (fine — it prints 1-bit anyway). 0 is a no-op.
// Dilation grows the ink box by `steps` px on every side (symmetric, so the
// centre doesn't move); keep ≥ steps px of blank around ink (renderText trim
// slack does) or call centerInk afterwards.
export function applyWeight(srcCanvas, steps) {
  const n = Math.round(steps);
  if (!n) return srcCanvas;
  const { w, h, img, mask } = readMask(srcCanvas);
  let ink = mask;
  const dilate = n > 0;
  let next = new Uint8Array(w * h);
  for (let s = 0; s < Math.abs(n); s++) {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        const l = x > 0 ? ink[p - 1] : 0, r = x < w - 1 ? ink[p + 1] : 0;
        const u = y > 0 ? ink[p - w] : 0, d = y < h - 1 ? ink[p + w] : 0;
        next[p] = dilate ? (ink[p] | l | r | u | d) : (ink[p] & l & r & u & d);
      }
    }
    [ink, next] = [next, ink];
  }
  return putMask(makeCanvas(w, h), ink, img);
}

// Enforce a minimum printed length: if the source is shorter than `minPx`,
// return a NEW canvas of that height with the content centered on white (adds
// blank leader/trailer). Shorter sources are returned untouched. The canvas
// width matches the print width 1:1, so `minPx` == page-length in dots.
// (Superseded for slips by computePageMargins({ minSlipLenPx }) + composeSlip,
// which also compensates for the tear gap; kept for compatibility.)
export function padToLength(srcCanvas, minPx) {
  const min = Math.round(minPx || 0);
  if (min <= 0 || srcCanvas.height >= min) return srcCanvas;
  const c = whiteCanvas(srcCanvas.width, min);
  ctx2d(c).drawImage(srcCanvas, 0, Math.round((min - srcCanvas.height) / 2));
  return c;
}

// Pack a canvas to a 1-bit raster.
// threshold: luminance (0..255) below which a pixel is treated as "ink".
// yScale: raster rows per canvas row. Compose everything in SQUARE pixels at the
//   across-paper resolution (so 1 canvas px == 1 ESC J feed unit); if the
//   printer's raster rows advance the paper more than one feed unit (PeriPage
//   A6+ V1.12_304dpi: rows are 1/6 mm, feed units 1/12 mm -> yScale 0.5), pass
//   that ratio and the image is resampled vertically here. Resampling is area
//   coverage (ink if ≥ 50% of the covered source rows are ink) plus a survival
//   pass: every inked source pixel forces ink in the output row that contains
//   its centre, so 1–2 px lines never vanish.
// Returns { raster, height (= raster rows), width }.
export function canvasToRaster(canvas, rowBytes, threshold = 128, { yScale = 1 } = {}) {
  const width = rowBytes * 8;
  let src = canvas;
  if (canvas.width !== width) {
    // Scale-to-fit onto a width-correct working canvas (keeps aspect ratio).
    const height = Math.max(1, Math.round(canvas.height * (width / canvas.width)));
    src = whiteCanvas(width, height);
    ctx2d(src).drawImage(canvas, 0, 0, width, height);
  }
  const H = src.height;
  const d = ctx2d(src).getImageData(0, 0, width, H).data;
  const thr = threshold * 1000;
  const ys = Number(yScale) > 0 ? Number(yScale) : 1;

  if (Math.abs(ys - 1) < 1e-9) {
    const raster = new Uint8Array(H * rowBytes);
    for (let y = 0, i = 0, o = 0; y < H; y++) {
      for (let xb = 0; xb < rowBytes; xb++, o++) {
        let byte = 0;
        for (let bit = 0x80; bit; bit >>= 1, i += 4) {
          // transparent counts as white/background
          if (d[i + 3] >= 128 && d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114 < thr) byte |= bit;
        }
        raster[o] = byte;
      }
    }
    return { raster, height: H, width };
  }

  const mask = inkMask(d, width * H, threshold);
  const outH = Math.max(1, Math.round(H * ys));
  const inv = H / outH; // source rows per output row (exact, so the length is preserved)
  const out = new Uint8Array(outH * width);
  const cov = new Float32Array(width);
  for (let j = 0; j < outH; j++) {
    const y0 = j * inv, y1 = Math.min(H, (j + 1) * inv);
    cov.fill(0);
    for (let r = Math.floor(y0); r < y1; r++) {
      const ov = Math.min(r + 1, y1) - Math.max(r, y0);
      if (ov <= 0) continue;
      const base = r * width;
      for (let x = 0; x < width; x++) if (mask[base + x]) cov[x] += ov;
    }
    const need = 0.5 * (y1 - y0) - 1e-6;
    const ob = j * width;
    for (let x = 0; x < width; x++) if (cov[x] >= need) out[ob + x] = 1;
  }
  for (let r = 0; r < H; r++) { // survival pass
    const j = Math.min(outH - 1, Math.floor((r + 0.5) / inv));
    const base = r * width, ob = j * width;
    for (let x = 0; x < width; x++) if (mask[base + x]) out[ob + x] = 1;
  }
  const raster = new Uint8Array(outH * rowBytes);
  for (let j = 0, p = 0, o = 0; j < outH; j++) {
    for (let xb = 0; xb < rowBytes; xb++, o++) {
      let byte = 0;
      for (let bit = 0x80; bit; bit >>= 1, p++) if (out[p]) byte |= bit;
      raster[o] = byte;
    }
  }
  return { raster, height: outH, width };
}

/**
 * Proportion (row-scale) test slip, for printers whose raster rows don't
 * advance the paper by exactly one across-dot. Compact 2-column grid: one
 * square with an inscribed circle (~15.5 mm across at true scale) per
 * candidate scale, a big letter inside and its scale under it. Shape k is
 * pre-squashed vertically by scales[k], i.e. drawn as it would need to be IF
 * that scale were the truth. Print it with yScale = 1 (no correction). On
 * paper, the shape whose circle is ROUND (square is square) names the true
 * row scale. Whole slip ≈ 30 mm of canvas = ≤ 60 mm of paper even on a
 * double-height printer.
 *
 * UI: "Print proportion test" -> canvasToRaster(slip, rowBytes, 128, { yScale: 1 })
 *     -> "Which letter's circle looks round?" [A 0.5] [B 0.67] [C 0.75] [D 1]
 *     -> settings.rowScale = chosen scale, then every print uses
 *        canvasToRaster(..., { yScale: settings.rowScale }).
 * opts: { scales = [0.5, 0.67, 0.75, 1], dotsPerMm = W / 48 (A6/A6+ print
 * 48 mm wide), diameterMm = 15.5 }. The returned canvas carries
 * `.proportionLayout = [{ letter, scale, x, y, w, h }]` (square boxes, px).
 */
export function renderProportionTest(W, { scales = [0.5, 0.67, 0.75, 1], dotsPerMm = W / 48, diameterMm = 15.5 } = {}) {
  const cols = 2;
  const side = Math.round(diameterMm * dotsPerMm);
  const gapY = Math.round(1.2 * dotsPerMm);
  const cellW = W / cols;
  const heights = scales.map((s) => Math.max(8, Math.round(side * s)));
  const rowsH = [];
  for (let i = 0; i < scales.length; i += cols) rowsH.push(Math.max(...heights.slice(i, i + cols)));
  const H = gapY + rowsH.reduce((a, h) => a + h + gapY, 0);
  const c = whiteCanvas(W, H);
  const x = ctx2d(c);
  x.fillStyle = '#000';
  x.strokeStyle = '#000';
  const lw = Math.max(2, Math.round(dotsPerMm * 0.35));
  const layout = [];
  let y = gapY;
  rowsH.forEach((rowH, r) => {
    for (let k = r * cols; k < Math.min(scales.length, (r + 1) * cols); k++) {
      const s = scales[k], h = heights[k];
      const letter = String.fromCharCode(65 + k);
      const x0 = Math.round(cellW * (k % cols) + (cellW - side) / 2);
      const y0 = y + Math.round((rowH - h) / 2);
      x.lineWidth = lw;
      x.strokeRect(x0 + lw / 2, y0 + lw / 2, side - lw, h - lw);
      x.beginPath();
      x.ellipse(x0 + side / 2, y0 + h / 2, side / 2 - lw * 1.5, Math.max(1, h / 2 - lw * 1.5 * s), 0, 0, Math.PI * 2);
      x.stroke();
      // big letter + scale, squashed like the shape so they read normally on paper
      x.save();
      x.translate(x0 + side / 2, y0 + h / 2);
      x.scale(1, s);
      x.textAlign = 'center';
      x.textBaseline = 'alphabetic';
      x.font = `bold ${Math.round(side * 0.42)}px Arial, Helvetica, sans-serif`;
      x.fillText(letter, 0, side * 0.12);
      x.font = `bold ${Math.round(side * 0.15)}px Arial, Helvetica, sans-serif`;
      x.fillText(`×${s}`, 0, side * 0.3);
      x.restore();
      layout.push({ letter, scale: s, x: x0, y: y0, w: side, h });
    }
    y += rowH + gapY;
  });
  c.proportionLayout = layout;
  return c;
}

/**
 * Tear-gap calibration slip. Print it with NO feed after it (feedDots 0 — see
 * layout.js CALIBRATION), then tear at the tear bar.
 *
 * It's a ruler measured from the LAST printed row (bottom of the canvas = 0 mm).
 * Rows less than G mm from the end never get past the tear bar, so they stay in
 * the printer; the lowest ruler mark left on the torn slip is G (in mm, to the
 * next whole mm). Each mm has an underlined number sitting just ABOVE its line,
 * staggered across 4 columns so every number is big (≈3.5 mm tall); multiples of
 * 5 are white-on-black. A number whose underline survived is always complete.
 *
 * User instructions this implies (for the UI wizard):
 *   Step 1 — "Print calibration slip": "Tap Print, wait for the printer to
 *     stop, then tear the slip off against the serrated edge, exactly as you
 *     would during the show."
 *   Step 2 — "What number is at the torn edge?": "Look at the torn bottom edge of
 *     the slip. Find the LOWEST number whose underline is still fully on the
 *     slip (ignore numbers cut in half). Enter that number." -> tearGapMm.
 *   Then: "Tap Feed & tear to clear the leftover ruler from the printer" (the
 *     part below the tear is still inside; feed ≥ G + 5 mm and tear it away).
 *   Sanity: if the slip shows the "0" line, the gap is 0 or the printer fed
 *     extra paper by itself — enter 0 / re-check feed settings.
 *
 * opts: { maxMm = 40, dotsPerMm = 8, title }
 */
export function renderCalibration(printWidth, opts = {}) {
  const { maxMm = 40, dotsPerMm = 8, title = 'TEAR-GAP CALIBRATION' } = opts;
  const W = Math.round(printWidth);
  const cols = 4;
  const labelPx = 30;   // font size; digits ≈ 22 px ≈ 2.8 mm tall
  const header = 96;
  const headroom = Math.ceil(labelPx * 1.2) + 4;
  const rulerLen = maxMm * dotsPerMm + 1;
  const H = header + headroom + rulerLen;
  const c = whiteCanvas(W, H);
  const x = ctx2d(c);
  x.fillStyle = '#000';
  const rowOf = (mm) => H - 1 - Math.round(mm * dotsPerMm); // 0 mm = last printed row

  // Header
  x.textAlign = 'center';
  x.textBaseline = 'top';
  x.font = `bold ${Math.round(W * 0.07)}px Arial, Helvetica, sans-serif`;
  x.fillText(title, W / 2, 6);
  x.font = `bold ${Math.round(W * 0.042)}px Arial, Helvetica, sans-serif`;
  x.fillText('Tear off. Find the lowest number whose', W / 2, 44);
  x.fillText('underline is complete = tear gap in mm', W / 2, 66);

  // Left ruler: spine + a tick every mm (longer at 5 / 10).
  const rulerW = 44;
  x.fillRect(0, rowOf(maxMm) - 1, 3, rulerLen + 1);
  for (let mm = 0; mm <= maxMm; mm++) {
    const len = mm % 10 === 0 ? rulerW : mm % 5 === 0 ? 30 : 16;
    x.fillRect(0, rowOf(mm) - 1, len, 2);
  }

  // Staggered underlined labels.
  const colX0 = rulerW + 8, colW = (W - colX0 - 4) / cols;
  x.font = `bold ${labelPx}px Arial, Helvetica, sans-serif`;
  x.textBaseline = 'alphabetic';
  for (let mm = 0; mm <= maxMm; mm++) {
    const y = rowOf(mm);
    const cx = colX0 + colW * (mm % cols) + colW / 2;
    const ux0 = Math.round(cx - colW / 2 + 3), uw = Math.round(colW - 6);
    x.fillStyle = '#000';
    x.fillRect(ux0, y - 2, uw, 3); // underline, its bottom row is exactly the mm row
    const label = String(mm);
    if (mm % 5 === 0) {
      const bh = 27; // leaves a 2-row gap below the underline of the label above
      x.fillRect(ux0, y - 2 - bh, uw, bh);
      x.fillStyle = '#fff';
    }
    x.textAlign = 'center';
    x.fillText(label, cx, y - 6);
    x.fillStyle = '#000';
  }
  return c;
}

// A test pattern: borders, gradient bars and labelled text, to verify a printer
// works and is set to the right width. Returns a canvas.
export function renderTestPattern(width, label = 'TEST OK') {
  const height = Math.round(width * 0.55);
  const canvas = whiteCanvas(width, height);
  const ctx = ctx2d(canvas);
  ctx.fillStyle = '#000';
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#000';
  ctx.strokeRect(6, 6, width - 12, height - 12);
  // Vertical stripes of increasing width (checks horizontal resolution).
  let x = 20;
  for (let w = 1; x + w < width - 20 && w < 24; w += 1) {
    ctx.fillRect(x, 24, w, 40);
    x += w + w;
  }
  ctx.font = `bold ${Math.round(width * 0.16)}px Arial, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, width / 2, height * 0.62);
  ctx.font = `${Math.round(width * 0.06)}px Arial, sans-serif`;
  ctx.fillText(`${width}px wide`, width / 2, height * 0.85);
  return canvas;
}
