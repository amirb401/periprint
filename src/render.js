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
export function renderText(text, printWidth, opts = {}) {
  const { orientation = 'fill', paddingPct = 10, font = 'Arial, Helvetica, sans-serif', lineSpacing = 1.2, hMargin = 16, maxFont = 1200 } = opts;
  const lines = (text || '').replace(/\r/g, '').split('\n');
  const measure = document.createElement('canvas').getContext('2d');
  const pad = Math.min(0.45, Math.max(0, paddingPct / 100));
  const fitFont = (budget) => {
    for (let s = maxFont; s >= 8; s -= 2) {
      measure.font = `bold ${s}px ${font}`;
      if (budget(s)) return s;
    }
    return 8;
  };

  if (orientation === 'upright') {
    const usable = printWidth - hMargin * 2;
    const fs = fitFont(() => Math.max(...lines.map((l) => measure.measureText(l || ' ').width)) <= usable);
    const lineH = Math.round(fs * lineSpacing);
    const textH = lines.length * lineH;
    const height = Math.max(textH + 2, Math.round(textH / (1 - 2 * pad)));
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
  const fs = fitFont((s) => lines.length * (s * lineSpacing) <= crossBudget);
  const lineH = Math.round(fs * lineSpacing);
  measure.font = `bold ${fs}px ${font}`;
  const textLen = Math.max(...lines.map((l) => measure.measureText(l || ' ').width));
  const length = Math.max(textLen + 2, Math.round(textLen / (1 - 2 * pad)));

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
