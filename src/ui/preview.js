// The paper slip: shows the exact print, on thermal-paper tone, with subtly
// torn ends. In 'fill' orientation the slip is shown lying sideways (rotated a
// quarter turn) so the prediction reads normally — it's still the same pixels.
import { h } from './dom.js';

const PAPER = '#ece6d8';
const INK = '#26221e';

// Deterministic jagged edge so the tear doesn't jitter on every keystroke.
function tornPolygon(seed, horizontal) {
  let a = seed >>> 0 || 7;
  const rnd = () => { a = (a * 1664525 + 1013904223) >>> 0; return a / 4294967296; };
  const teeth = 22;
  const amp = 4; // px
  const edge = (fixedPct, inward) => {
    const pts = [];
    for (let i = 0; i <= teeth; i++) {
      const t = (i / teeth) * 100;
      const d = (rnd() * amp).toFixed(1);
      pts.push(horizontal
        ? `calc(${fixedPct}% ${inward} ${d}px) ${t}%`
        : `${t}% calc(${fixedPct}% ${inward} ${d}px)`);
    }
    return pts;
  };
  // horizontal (sideways slip): torn on left & right; else torn top & bottom.
  const first = edge(0, '+');
  const second = edge(100, '-').reverse();
  return `polygon(${[...first, ...second].join(',')})`;
}

export function createSlip({ compact = false } = {}) {
  const canvas = h('canvas.slip__paper', { 'aria-hidden': 'true' });
  const empty = h('div.slip__empty', compact ? '' : 'Your prediction appears here, exactly as it prints.');
  const meta = h('div.slip__meta');
  const frame = h('div.slip__frame', canvas);
  const root = h(`div.slip${compact ? '.slip--compact' : ''}`, frame, empty, compact ? null : meta);
  root.dataset.empty = 'true';
  let lastSeed = -1;

  function show(src, { orientation = 'fill', slipLenPx = 0, dotsPerMm = 8, note = '' } = {}) {
    if (!src) {
      root.dataset.empty = 'true';
      meta.textContent = '';
      return;
    }
    root.dataset.empty = 'false';
    const sideways = orientation !== 'upright';
    const w = sideways ? src.height : src.width;
    const hgt = sideways ? src.width : src.height;
    canvas.width = w;
    canvas.height = hgt;
    const x = canvas.getContext('2d');
    x.save();
    x.fillStyle = PAPER;
    x.fillRect(0, 0, w, hgt);
    x.globalCompositeOperation = 'multiply';
    if (sideways) { x.translate(w, 0); x.rotate(Math.PI / 2); }
    x.drawImage(src, 0, 0);
    x.restore();
    x.save();
    x.globalCompositeOperation = 'lighten';
    x.fillStyle = INK;
    x.fillRect(0, 0, w, hgt);
    x.restore();
    root.classList.toggle('slip--sideways', sideways);
    root.style.setProperty('--slip-ratio', `${w} / ${hgt}`);
    const seed = (w * 31 + hgt) | 0;
    if (seed !== lastSeed) {
      frame.style.clipPath = tornPolygon(seed, sideways);
      lastSeed = seed;
    }
    const cm = (slipLenPx || src.height) / dotsPerMm / 10;
    meta.textContent = `≈ ${cm.toFixed(1)} cm slip${note ? `, ${note}` : ''}`;
  }

  return { el: root, show, canvas };
}
