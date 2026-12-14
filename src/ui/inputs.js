// The four ways to enter a prediction. Each factory returns
//   { el, content(), clear(), focus?(), set?(content) }
// and calls onChange() whenever the content changes.
import { h, icon } from './dom.js';
import { SUITS } from './compose.js';
import { hasHebrew } from './fonts.js';

// ───────────────────────────── Text ──────────────────────────────────────────
export function textInput({ onChange }) {
  const ta = h('textarea.text-in', {
    id: 'textInput',
    name: 'prediction',
    rows: 2,
    placeholder: 'Type the prediction',
    autocomplete: 'off',
    autocapitalize: 'characters',
    spellcheck: false,
    dir: 'auto',
    enterkeyhint: 'done',
    'aria-label': 'Prediction text',
  });
  // Hebrew: lang follows the content and auto-capitalise is turned off so it
  // can't fight the Hebrew keyboard (only switched between compositions).
  const syncLang = () => {
    const he = hasHebrew(ta.value);
    if (he) ta.lang = 'he'; else ta.removeAttribute('lang');
    const cap = he ? 'off' : 'characters';
    if (ta.getAttribute('autocapitalize') !== cap) ta.setAttribute('autocapitalize', cap);
  };
  ta.addEventListener('input', (e) => { if (!e.isComposing) syncLang(); onChange(); });
  ta.addEventListener('compositionend', syncLang);
  return {
    el: h('div.input.input--text', h('label.sr-only', { for: 'textInput' }, 'Prediction text'), ta),
    content: () => ({ kind: 'text', text: ta.value }),
    clear: () => { ta.value = ''; syncLang(); onChange(); },
    focus: () => ta.focus({ preventScroll: true }),
    set: (c) => { ta.value = c.text || ''; syncLang(); onChange(); },
  };
}

// ───────────────────────────── Number pad ────────────────────────────────────
export function numberPad({ onChange }) {
  let value = '';
  const display = h('output.num-display', { 'aria-live': 'polite', 'aria-label': 'Number' });
  const paint = () => {
    display.textContent = value || '';
    display.dataset.empty = value ? 'false' : 'true';
  };
  const press = (k) => {
    if (k === 'back') value = value.slice(0, -1);
    else if (k === 'clear') value = '';
    else if (value.length < 12) value += k;
    paint();
    onChange();
  };
  const key = (k, label, cls = '') => h(`button.num-key${cls}`, {
    type: 'button',
    'aria-label': k === 'back' ? 'Delete digit' : k === 'clear' ? 'Clear number' : k,
    on: { click: () => press(k) },
  }, label);
  const keys = h('div.num-grid',
    ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => key(d, d)),
    key('clear', 'Clear', '.num-key--soft'),
    key('0', '0'),
    key('back', icon('backspace'), '.num-key--soft'),
  );
  // Desktop: physical digits work while the pad is visible.
  const onKey = (e) => {
    if (!keys.isConnected || keys.offsetParent === null) return;
    if (e.target.matches?.('input, textarea, select')) return;
    if (/^[0-9]$/.test(e.key)) press(e.key);
    else if (e.key === 'Backspace') press('back');
    else if (e.key === 'Escape') press('clear');
  };
  document.addEventListener('keydown', onKey);
  paint();
  return {
    el: h('div.input.input--number', display, keys),
    content: () => ({ kind: 'text', text: value }),
    clear: () => { value = ''; paint(); onChange(); },
    set: (c) => { value = (c.text || '').replace(/\D/g, '').slice(0, 12); paint(); onChange(); },
  };
}

// ───────────────────────────── Playing card ──────────────────────────────────
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const SUIT_NAMES = { S: 'Spades', H: 'Hearts', D: 'Diamonds', C: 'Clubs' };
export function cardPicker({ onChange }) {
  let rank = null, suit = null;
  const shown = h('div.card-shown', { 'aria-live': 'polite' });
  const rankBtns = RANKS.map((r) => h('button.chip.card-rank', {
    type: 'button', 'aria-pressed': 'false', on: { click: () => { rank = r; paint(); onChange(); } },
  }, r));
  const suitBtns = Object.entries(SUITS).map(([k, sym]) => h(`button.chip.card-suit.card-suit--${k}`, {
    type: 'button', 'aria-pressed': 'false', 'aria-label': SUIT_NAMES[k],
    on: { click: () => { suit = k; paint(); onChange(); } },
  }, sym));
  const paint = () => {
    rankBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(RANKS[i] === rank)));
    suitBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(Object.keys(SUITS)[i] === suit)));
    shown.textContent = rank || suit ? `${rank || '–'}${suit ? SUITS[suit] : ''}` : 'Pick a card';
    shown.dataset.red = String(suit === 'H' || suit === 'D');
    shown.dataset.empty = String(!rank && !suit);
  };
  paint();
  return {
    el: h('div.input.input--card', shown, h('div.card-ranks', rankBtns), h('div.card-suits', suitBtns)),
    content: () => ({ kind: 'card', rank, suit }),
    clear: () => { rank = null; suit = null; paint(); onChange(); },
  };
}

// ───────────────────────────── Draw ──────────────────────────────────────────
export function drawPad({ onChange, getWidth, getOrientation, getBrush, setBrush }) {
  const canvas = h('canvas.draw-canvas', { 'aria-label': 'Drawing area. Draw with your finger.' });
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const undoStack = [];
  let strokes = 0, drawing = false, last = null;

  const size = () => {
    const w = getWidth();
    canvas.width = w;
    canvas.height = Math.round(w * (getOrientation() === 'upright' ? 0.7 : 1.6));
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    undoStack.length = 0;
    strokes = 0;
    sync();
  };
  const pt = (e) => {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * (canvas.width / r.width), y: (e.clientY - r.top) * (canvas.height / r.height) };
  };
  const seg = (a, b) => {
    ctx.strokeStyle = '#000';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = getBrush() * (canvas.width / 384);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  };
  let pending = 0;
  const changedSoon = () => { if (!pending) pending = requestAnimationFrame(() => { pending = 0; onChange(); }); };
  canvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    undoStack.push(ctx.getImageData(0, 0, canvas.width, canvas.height));
    if (undoStack.length > 25) undoStack.shift();
    drawing = true;
    last = pt(e);
    try { canvas.setPointerCapture(e.pointerId); } catch { /* synthetic / already released */ }
    seg(last, { x: last.x + 0.01, y: last.y });
    strokes++;
    sync();
    changedSoon();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const co = e.getCoalescedEvents?.();
    const events = co && co.length ? co : [e];
    for (const ev of events) { const p = pt(ev); seg(last, p); last = p; }
    changedSoon();
  });
  const end = () => { if (drawing) { drawing = false; onChange(); } };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);

  const undoBtn = h('button.tool', { type: 'button', on: { click: () => {
    const img = undoStack.pop();
    if (!img) return;
    ctx.putImageData(img, 0, 0);
    strokes = Math.max(0, strokes - 1);
    sync();
    onChange();
  } } }, icon('undo'), h('span', 'Undo'));
  const clearBtn = h('button.tool', { type: 'button', on: { click: () => { size(); onChange(); } } }, icon('trash'), h('span', 'Clear'));
  const brush = h('input.brush', { type: 'range', name: 'brush', min: 2, max: 24, value: getBrush(), 'aria-label': 'Brush size' });
  const paintBrush = () => brush.style.setProperty('--fill', `${((brush.value - 2) / 22) * 100}%`);
  brush.addEventListener('input', () => { setBrush(Number(brush.value)); paintBrush(); });
  paintBrush();
  const sync = () => { undoBtn.disabled = !undoStack.length; clearBtn.disabled = !strokes; };

  size();
  return {
    el: h('div.input.input--draw',
      h('div.draw-surface', canvas),
      h('div.draw-tools', undoBtn, clearBtn, h('label.brush-wrap', h('span.brush-dot'), brush)),
    ),
    content: () => ({ kind: 'image', canvas, blank: strokes === 0 }),
    clear: () => { size(); onChange(); },
    resize: () => { size(); onChange(); },
  };
}
