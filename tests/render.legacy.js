// FROZEN COPY of src/render.js before ink-box centring (commit 63f734f). Used only by
// tests/render-harness.html to report before/after centring offsets. Do not import from app code.
// Render pipeline: turn text or a drawing into a 1-bit raster the printer wants.
// Everything renders onto a canvas whose width == the printer's pixel width,
// then gets packed to bytes (8 px/byte, MSB = leftmost, dark pixel -> bit 1).

// Render `text` as large as possible, black-on-white, centered, onto a canvas
// `printWidth` px wide. Returns the canvas.
//
// orientation 'fill' (default): text is rotated 90° so it runs DOWN the paper
// length — a number can then be huge. The glyph height fills the printer width;
// `paddingPct`% blank is added before/after along the length. (This is the
// big-sideways look you read by turning the strip.)
// orientation 'upright': normal reading direction, fit to the printer width,
// with `paddingPct`% blank above/below (smaller, reads directly off the strip).
// `fitLengthPx` (optional): force the output to exactly this length (down the
// paper) and grow the text to fill it, keeping `paddingPct`% blank at each end —
// for fixed-length (pre-cut paper) printing. The text is still bounded by the
// printer width, so very short text stays width-limited and simply centers.
// When omitted (0), the length follows the text size as before.
export function renderText(text, printWidth, opts = {}) {
  const { orientation = 'fill', paddingPct = 10, font = 'Arial, Helvetica, sans-serif', lineSpacing = 1.2, hMargin = 16, maxFont = 1200, fitLengthPx = 0 } = opts;
  const lines = (text || '').replace(/\r/g, '').split('\n');
  const measure = document.createElement('canvas').getContext('2d');
  const pad = Math.min(0.45, Math.max(0, paddingPct / 100));
  const fitLen = fitLengthPx > 0 ? Math.round(fitLengthPx) : 0;
  const usableLen = fitLen * (1 - 2 * pad); // length available for text after padding
  const fitFont = (budget) => {
    for (let s = maxFont; s >= 8; s -= 2) {
      measure.font = `bold ${s}px ${font}`;
      if (budget(s)) return s;
    }
    return 8;
  };
  // Real ink extent of the line block at font size `s`: the longest line's width
  // and the block's true height from actual glyph bounds. The nominal font size
  // runs ~30% taller than digits, and that slack is exactly what left big blank
  // margins — so fixed-mode fitting measures the real glyphs instead.
  const measureBlock = (s) => {
    measure.font = `bold ${s}px ${font}`;
    let maxW = 0, glyphH = 0;
    for (const l of lines) {
      const m = measure.measureText(l || ' ');
      maxW = Math.max(maxW, m.width);
      const h = (m.actualBoundingBoxAscent || s * 0.72) + (m.actualBoundingBoxDescent || s * 0.04);
      glyphH = Math.max(glyphH, h);
    }
    const blockH = (lines.length - 1) * s * lineSpacing + glyphH; // stacked lines + gaps
    return { maxW, blockH };
  };

  if (orientation === 'upright') {
    const usable = printWidth - hMargin * 2;
    // Width-fit as before; when filling a fixed page, also grow the real glyph
    // block to fill the usable length — take the largest font meeting both.
    const fs = fitFont((s) => {
      const b = measureBlock(s);
      if (b.maxW > usable) return false;
      if (fitLen && b.blockH > usableLen) return false;
      return true;
    });
    const lineH = Math.round(fs * lineSpacing);
    const textH = lines.length * lineH;
    const height = fitLen || Math.max(textH + 2, Math.round(textH / (1 - 2 * pad)));
    const top = Math.round((height - textH) / 2);
    const canvas = document.createElement('canvas');
    canvas.width = printWidth;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, printWidth, height);
    ctx.fillStyle = '#000';
    ctx.font = `bold ${fs}px ${font}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    lines.forEach((l, i) => ctx.fillText(l, printWidth / 2, top + lineH * (i + 0.5)));
    return canvas;
  }

  // fill: rotate 90°. The stacked line block fills the printer width (cross
  // axis); the line length becomes the print length (down the paper).
  const crossBudget = printWidth * 0.92; // small side margins
  // Dynamic keeps the original nominal-size fit (length follows the text). Fixed
  // grows the real glyph block to fill the page: ink height must fit the width
  // (cross axis) and the line length must fit the usable page length — largest
  // font meeting both. Measuring real glyphs is what makes the text fill the
  // width instead of leaving ~30% blank on each side.
  const fs = fitLen
    ? fitFont((s) => {
        const b = measureBlock(s);
        return b.blockH <= crossBudget && b.maxW <= usableLen;
      })
    : fitFont((s) => lines.length * (s * lineSpacing) <= crossBudget);
  const lineH = Math.round(fs * lineSpacing);
  measure.font = `bold ${fs}px ${font}`;
  const textLen = Math.max(...lines.map((l) => measure.measureText(l || ' ').width));
  const length = fitLen || Math.max(textLen + 2, Math.round(textLen / (1 - 2 * pad)));

  const canvas = document.createElement('canvas');
  canvas.width = printWidth;
  canvas.height = length;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, printWidth, length);
  ctx.fillStyle = '#000';
  ctx.font = `bold ${fs}px ${font}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.save();
  ctx.translate(printWidth / 2, length / 2);
  ctx.rotate(-Math.PI / 2);
  lines.forEach((l, i) => ctx.fillText(l, 0, lineH * (i - (lines.length - 1) / 2)));
  ctx.restore();
  return canvas;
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

// "Faded ink" effect: make the strokes look written-a-while-ago rather than
// freshly printed. Since the printer is 1-bit (a dot is on or off, no grey), we
// fake fading by removing a fraction of the ink dots — more aggressively at
// stroke edges (so lines also thin out), lightly in the interior (so fills go
// patchy). `pct` 0..100 sets the intensity. Deterministic given `seed`.
// Returns a NEW canvas; the input is left untouched.
export function applyFaint(srcCanvas, pct, seed = 1) {
  const amt = Math.min(100, Math.max(0, pct)) / 100;
  if (amt <= 0) return srcCanvas;
  const w = srcCanvas.width, h = srcCanvas.height;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.drawImage(srcCanvas, 0, 0);
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;

  // Snapshot the ink map first so erosion doesn't cascade within one pass.
  const ink = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const lum = d[i + 3] < 128 ? 255 : 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      ink[y * w + x] = lum < 128 ? 1 : 0;
    }
  }
  const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : ink[y * w + x]);
  const rand = mulberry32(seed >>> 0 || 1);
  const pInside = 0.45 * amt; // overall thinning of fills
  const pEdge = 0.85 * amt;   // stronger erosion at edges -> thinner strokes

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!ink[y * w + x]) continue;
      const edge = !at(x - 1, y) || !at(x + 1, y) || !at(x, y - 1) || !at(x, y + 1);
      if (rand() < (edge ? pEdge : pInside)) {
        const i = (y * w + x) * 4;
        d[i] = d[i + 1] = d[i + 2] = 255; d[i + 3] = 255; // erase this dot
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// "Ink bleed / jitter": nudge each row horizontally by a small, smoothly varying
// amount so straight strokes get a hand-drawn wobble (vertical strokes go wavy).
// `pct` 0..100 scales the max offset (~6px at 100%). Uses a mean-reverting random
// walk so the wobble looks organic, not like torn rows. Deterministic given
// `seed`; returns a NEW canvas (input untouched).
export function applyJitter(srcCanvas, pct, seed = 1) {
  const amt = Math.min(100, Math.max(0, pct)) / 100;
  const maxOff = Math.round(amt * 6);
  if (maxOff <= 0) return srcCanvas;
  const w = srcCanvas.width, h = srcCanvas.height;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h); // shifting exposes a strip on one side — keep it white
  const rand = mulberry32(seed >>> 0 || 1);
  let off = 0;
  for (let y = 0; y < h; y++) {
    off = off * 0.85 + (rand() - 0.5) * maxOff * 0.7; // smooth wander around 0
    if (off > maxOff) off = maxOff;
    if (off < -maxOff) off = -maxOff;
    ctx.drawImage(srcCanvas, 0, y, w, 1, Math.round(off), y, w, 1);
  }
  return c;
}

// Adjust stroke thickness of whatever is drawn (the text "brush"): positive
// `steps` dilate the ink (thicker, marker-like), negative erode it (thinner,
// fine-pen). Each step is ~1px at the 384px print resolution. Returns a NEW
// canvas; binarizes (fine — it prints 1-bit anyway). 0 is a no-op.
export function applyWeight(srcCanvas, steps) {
  const n = Math.round(steps);
  if (!n) return srcCanvas;
  const w = srcCanvas.width, h = srcCanvas.height;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.drawImage(srcCanvas, 0, 0);
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  let ink = new Uint8Array(w * h);
  for (let p = 0, i = 0; p < w * h; p++, i += 4) {
    const lum = d[i + 3] < 128 ? 255 : 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    ink[p] = lum < 128 ? 1 : 0;
  }
  const dilate = n > 0;
  const at = (a, x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : a[y * w + x]);
  for (let s = 0; s < Math.abs(n); s++) {
    const next = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        const nbrs = ink[p] && at(ink, x - 1, y) && at(ink, x + 1, y) && at(ink, x, y - 1) && at(ink, x, y + 1);
        const any = ink[p] || at(ink, x - 1, y) || at(ink, x + 1, y) || at(ink, x, y - 1) || at(ink, x, y + 1);
        next[p] = dilate ? (any ? 1 : 0) : (nbrs ? 1 : 0);
      }
    }
    ink = next;
  }
  for (let p = 0, i = 0; p < w * h; p++, i += 4) {
    const v = ink[p] ? 0 : 255;
    d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// Enforce a minimum printed length: if the source is shorter than `minPx`,
// return a NEW canvas of that height with the content centered on white (adds
// blank leader/trailer). Shorter sources are returned untouched. The canvas
// width matches the print width 1:1, so `minPx` == page-length in dots.
export function padToLength(srcCanvas, minPx) {
  const min = Math.round(minPx || 0);
  if (min <= 0 || srcCanvas.height >= min) return srcCanvas;
  const c = document.createElement('canvas');
  c.width = srcCanvas.width;
  c.height = min;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(srcCanvas, 0, Math.round((min - srcCanvas.height) / 2));
  return c;
}

// Pack a canvas to a 1-bit raster. Pads height up so it's an exact byte grid.
// threshold: luminance (0..255) below which a pixel is treated as "ink".
export function canvasToRaster(canvas, rowBytes, threshold = 128) {
  const width = rowBytes * 8;
  // Scale-to-fit onto a width-correct working canvas (keeps aspect ratio).
  const scale = width / canvas.width;
  const height = Math.max(1, Math.round(canvas.height * scale));
  const work = document.createElement('canvas');
  work.width = width;
  work.height = height;
  const ctx = work.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(canvas, 0, 0, width, height);

  const { data } = ctx.getImageData(0, 0, width, height);
  const raster = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const a = data[i + 3];
      // transparent counts as white/background
      const lum = a < 128 ? 255 : 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      if (lum < threshold) raster[y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return { raster, height, width };
}

// A test pattern: borders, gradient bars and labelled text, to verify a printer
// works and is set to the right width. Returns a canvas.
export function renderTestPattern(width, label = 'TEST OK') {
  const height = Math.round(width * 0.55);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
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
