// Content -> printable slip, using the engine's render + layout modules.
// One function builds BOTH the preview and the raster, so the preview is
// exactly what prints (effects are seeded from content + settings).
//
// content:
//   { kind: 'text', text }
//   { kind: 'card', rank, suit }          (rendered via render.renderSymbol if
//                                          present, else as text "Q♥")
//   { kind: 'image', canvas }             (finger drawing / relay PNG)
//   { kind: 'strokes', letters, dir, size } (Pocket Writing: one swipe per
//                                          letter, laid out as a line)
// Returns null when there's nothing to print, else
//   { label, preview: canvas (torn-slip view), print: canvas (raster source),
//     feedDots, centred }

import { fontById, strokeFor, fontReady as fontReadyById } from './fonts.js';
import { glyphSet, renderHandwriting, missingChars } from './handwriting.js';
import { normalizeLetters, layoutLine, letterCount, pocketLabel } from '../integrations/pocket.js';

export const SUITS = { S: '♠', H: '♥', D: '♦', C: '♣' };
export const fontReady = (id) => fontReadyById(id);

// Fallbacks while protocol.js MODELS lacks dpm/rowScale (it has them now).
const DPM_FALLBACK = { 'A6+': 12 };
const ROWSCALE_FALLBACK = { 'A6+': 0.5 };

// Per-model geometry: print width, dots per mm across the head, and raster
// rows per square pixel along the paper (user override wins).
export function modelSpec(engine, s) {
  const M = engine.protocol.MODELS;
  const key = M[s.model] ? s.model : 'A6';
  const m = M[key];
  const dpm = m.dpm || DPM_FALLBACK[key] || engine.protocol.DOTS_PER_MM || 8;
  const rowScale = Number(s.rowScale) > 0 ? Number(s.rowScale) : (m.rowScale || ROWSCALE_FALLBACK[key] || 1);
  return { key, W: m.width, rowBytes: m.rowBytes, dpm, rowScale };
}

// Is handwriting going to be used for this content?
export function usesHandwriting(content, s) {
  return s.handwriting === 'mine' && !!glyphSet() && (content?.kind === 'text' || content?.kind === 'card');
}
export const handwritingGaps = (text) => missingChars(text, glyphSet());

function hashStr(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

export const cardText = (c) => `${c.rank}${SUITS[c.suit] || c.suit}`;

export function contentLabel(content) {
  if (!content) return '';
  if (content.kind === 'text') return content.text.replace(/\s+/g, ' ').trim();
  if (content.kind === 'card') return cardText(content);
  if (content.kind === 'strokes') return pocketLabel(content);
  return 'Drawing';
}

export function isEmpty(content) {
  if (!content) return true;
  if (content.kind === 'text') return !content.text.trim();
  if (content.kind === 'card') return !content.rank || !content.suit;
  if (content.kind === 'image') return !content.canvas || content.blank;
  if (content.kind === 'strokes') return !letterCount(content.letters);
  return true;
}

export function printWidth(engine, s) {
  const { W, rowBytes, dpm } = modelSpec(engine, s);
  return { W, rowBytes, dpm };
}

export function composeSlip(content, s, engine) {
  if (isEmpty(content)) return null;
  const R = engine.render;
  const L = engine.layout;
  const { W, dpm: DPM } = modelSpec(engine, s);
  const style = s.style === 'print' ? 'print' : 'sharpie';
  const f = fontById(s.font);
  const font = f.family;
  const G = Math.round((s.tearGapMm || 0) * DPM);
  const fixedDots = s.dynamicLength ? 0 : Math.round(s.fixedCm * 10 * DPM);
  const padPct = Number(s.padPct) || 0;
  const feedMin = Math.round((s.feedMm || 0) * DPM);
  const modern = !!(R.centerInk && R.composeSlip && L?.computePageMargins);
  const usable = fixedDots && L?.maxContentLenPx ? L.maxContentLenPx({ pageLenPx: fixedDots, padPct, tearGapDots: G }) : 0;

  let c;
  const label = contentLabel(content);
  if (content.kind === 'image') {
    c = modern ? R.centerInk(content.canvas, { fit: true, fitLenPx: usable }) : content.canvas;
  } else if (content.kind === 'strokes') {
    // Sized and turned like text: letter height = the Size setting across the paper.
    const pen = Math.max(2, (Number(s.brush) || 6) * (W / 384));
    c = renderStrokes(content, W, R, {
      orientation: s.orientation, sizePct: Number(s.sizePct) || 30, fitLengthPx: modern ? usable : fixedDots,
      paddingPct: modern ? 0 : padPct, trim: modern, pen,
    });
  } else {
    let done = false;
    if (content.kind === 'card' && R.renderSymbol) {
      try {
        c = R.renderSymbol({ kind: 'card', rank: content.rank, suit: content.suit }, W, {
          orientation: s.orientation, font, fitLengthPx: usable, paddingPct: modern ? 0 : padPct, trim: true,
        });
        done = !!c;
      } catch { done = false; }
    }
    const text = content.kind === 'card' ? cardText(content) : content.text.trim();
    // Same seed for preview and print: derived from content + look settings.
    const seed = hashStr(`${content.kind}|${text}|${s.font}|${style}|${s.handwriting}|${s.orientation}|${s.scatter}|${s.tiltDeg}`);
    const scatter = Math.max(0, Math.min(100, Number(s.scatter ?? 25)));
    const sizePct = Number(s.sizePct) || 30;
    const strokePct = strokeFor(s);
    const fit = modern
      ? { orientation: s.orientation, fitLengthPx: usable, paddingPct: 0, trim: true }
      : { orientation: s.orientation, fitLengthPx: fixedDots, paddingPct: padPct };
    let hw = false;
    if (!done && usesHandwriting(content, s)) {
      try {
        c = renderHandwriting(text, W, glyphSet(), { ...fit, sizePct, seed, strokePct, scatter, tiltDeg: Number(s.tiltDeg ?? 3), penMm: 1.2, dotsPerMm: DPM, roughness: 0.35 });
        hw = true;
        done = !!c;
      } catch (e) { console.warn('handwriting failed', e); done = false; }
    }
    if (!done) c = R.renderText(text, W, { ...fit, font, fontWeight: f.weight, style, sizePct, seed, strokePct, scatter, tiltDeg: Number(s.tiltDeg ?? 3) });
    void hw; // pen thickness = strokePct (render), not applyWeight
  }

  // Faded ink / wobble: only for the clean Print style (Sharpie and
  // handwriting already carry their own variation).
  const fxOn = content.kind === 'image' || content.kind === 'strokes' || (s.style === 'print' && !usesHandwriting(content, s));
  const sig = `${content.kind}|${label}|${s.font}|${s.style}|${s.orientation}|${s.textWeight}|${s.model}`;
  if (fxOn && s.jitter && s.jitterPct > 0) c = R.applyJitter(c, s.jitterPct, hashStr(`${sig}|j${s.jitterPct}`));
  if (fxOn && s.faint && s.faintPct > 0) c = R.applyFaint(c, s.faintPct, hashStr(`${sig}|f${s.faintPct}`));

  if (modern) {
    c = R.centerInk(c);
    const m = L.computePageMargins({
      contentLenPx: c.height, pageLenPx: fixedDots, padPct, tearGapDots: G, feedDots: feedMin,
      marginPx: fixedDots ? null : Math.round((s.marginMm ?? 5) * DPM),
      minSlipLenPx: s.dynamicLength ? Math.round(s.pageMm * DPM) : 0,
    });
    return {
      label,
      preview: R.composeSlip(c, m, { preview: true }),
      print: R.composeSlip(c, m),
      feedDots: m.feedDots,
      centred: m.centred !== false,
    };
  }
  // Legacy pipeline (pre-layout.js render): pad and feed as v1 did.
  if (s.dynamicLength) c = R.padToLength(c, s.pageMm * DPM);
  else if (content.kind === 'image') c = R.padToLength(c, fixedDots);
  return { label, preview: c, print: c, feedDots: Math.max(feedMin, G), centred: true };
}

// A small picture of what a slip prints, for the queue: cropped to the ink,
// turned to read normally (sideways slips lie on their side, like the Stage
// preview), dark ink on paper tone. PNG data URL, or '' when blank.
export function slipThumb(preview, { sideways = false, maxPx = 360, R } = {}) {
  try {
    const ink = R?.cropInk ? R.cropInk(preview) : preview;
    if (!ink) return '';
    const iw = sideways ? ink.height : ink.width, ih = sideways ? ink.width : ink.height;
    const k = Math.min(1, maxPx / Math.max(iw, ih));
    const pad = 10;
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(iw * k) + 2 * pad);
    c.height = Math.max(1, Math.round(ih * k) + 2 * pad);
    const x = c.getContext('2d');
    x.fillStyle = '#ece6d8';
    x.fillRect(0, 0, c.width, c.height);
    x.save();
    x.globalCompositeOperation = 'multiply';
    x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
    x.translate(pad, pad);
    if (sideways) { x.translate(iw * k, 0); x.rotate(Math.PI / 2); }
    x.drawImage(ink, 0, 0, ink.width * k, ink.height * k);
    x.restore();
    return c.toDataURL('image/png');
  } catch { return ''; }
}
export const thumbSideways = (content, s) => content.kind !== 'image' && s.orientation !== 'upright';

// Pocket Writing letters -> ink block at scale s (px per letter height), placed
// on the page by render.fitAndPlace exactly like text.
function renderStrokes(content, W, R, { pen, ...fit }) {
  const line = layoutLine(normalizeLetters(content.letters, { size: content.size }), content.dir === 'rtl' ? 'rtl' : 'ltr');
  if (!line.strokes.length) return null;
  const build = (sc) => {
    const pad = Math.ceil(pen);
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.ceil(line.w * sc) + 2 * pad);
    c.height = Math.max(1, Math.ceil(line.h * sc) + 2 * pad);
    const x = c.getContext('2d');
    x.strokeStyle = '#000'; x.fillStyle = '#000';
    x.lineWidth = pen; x.lineCap = 'round'; x.lineJoin = 'round';
    for (const p of line.strokes) {
      x.beginPath();
      x.moveTo(pad + p[0] * sc, pad + p[1] * sc);
      if (p.length <= 2) x.lineTo(pad + p[0] * sc + 0.01, pad + p[1] * sc);
      for (let i = 2; i + 1 < p.length; i += 2) x.lineTo(pad + p[i] * sc, pad + p[i + 1] * sc);
      x.stroke();
    }
    return R.cropInk ? R.cropInk(c) : c;
  };
  return R.fitAndPlace(build, { w: line.w, h: line.h }, W, { ...fit, fixedPx: pen });
}

// Does render.canvasToRaster take { yScale } yet? (Checked once.)
let rasterTakesYScale = null;
function supportsYScale(fn) {
  if (rasterTakesYScale == null) { try { rasterTakesYScale = /yScale/.test(Function.prototype.toString.call(fn)); } catch { rasterTakesYScale = false; } }
  return rasterTakesYScale;
}
// Resample along the paper only (square preview px -> printer rows).
function scaleRows(canvas, k) {
  const c = document.createElement('canvas');
  c.width = canvas.width;
  c.height = Math.max(1, Math.round(canvas.height * k));
  const x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
  x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
  x.drawImage(canvas, 0, 0, c.width, c.height);
  return c;
}

// Turn a source canvas into a queue job payload. The preview stays square-
// pixel (true proportions); the raster gets the model's rows-per-px.
export function toJob(slip, s, engine, meta = {}, { yScale } = {}) {
  const spec = modelSpec(engine, s);
  const rowBytes = spec.rowBytes;
  const k = yScale ?? spec.rowScale;
  const R = engine.render;
  let out;
  if (k === 1) out = R.canvasToRaster(slip.print, rowBytes);
  else if (supportsYScale(R.canvasToRaster)) out = R.canvasToRaster(slip.print, rowBytes, 128, { yScale: k });
  else out = R.canvasToRaster(scaleRows(slip.print, k), rowBytes);
  const { raster, height } = out;
  return {
    label: slip.label,
    raster, rowBytes, height,
    type: s.printerType,
    concentration: Number(s.concentration),
    feedDots: slip.feedDots,
    meta,
  };
}

// A relay image (PNG data URL) -> canvas at print width.
export function imageFromDataUrl(dataUrl, W) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = W;
      c.height = Math.max(1, Math.round(img.height * (W / img.width)));
      const x = c.getContext('2d');
      x.fillStyle = '#fff';
      x.fillRect(0, 0, c.width, c.height);
      x.drawImage(img, 0, 0, c.width, c.height);
      resolve(c);
    };
    img.onerror = () => reject(new Error('bad image'));
    img.src = dataUrl;
  });
}
