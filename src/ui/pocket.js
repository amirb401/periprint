// Pocket Writing routine: a full-screen black pad for writing blind (phone in a
// pocket, under a table). Letters are cropped and set side by side (left to
// right, or right to left for Hebrew) and printed as one line, sized like text.
//
// Gestures (all by feel; every one answers with its own vibration):
//  - hold one finger still 2 s: start writing  /  stop and print
//  - swipe (while writing): a stroke. Another stroke (or a dot) started within
//    JOIN_MS of lifting joins the same letter (ה, ק, t, x, i); after JOIN_MS
//    with the finger up, the letter is done and the phone buzzes
//  - quick tap (while writing): word space, once the letter's buzz has come
//    (a tap sooner than that is the dot of the letter)
//  - two-finger tap (while writing): remove the last letter or space (or the
//    letter still being written)
//  - hold two fingers 2 s: leave Pocket Writing (unsent letters are dropped)
//  - the phone's Back button never leaves (an edge-swipe in a pocket would)
//
// The screen stays black; the letter being written is traced in a very dark
// grey so you can rehearse with the phone in view.
//
// No requestFullscreen(): Chrome then shows a "swipe to exit full screen" hint
// every time, and a page can't turn that off. The status bar is tinted black.
import { h } from './dom.js';
import { settings } from './settings.js';
import { log } from './diagnostics.js';
import { buzz } from './haptics.js';
import { packStroke, classifyRelease, letterCount, MOVE_PX, JOIN_MS } from '../integrations/pocket.js';

export const HOLD_MS = 2000;
const TWO_TAP_MS = 350;

export function createPocket(ctl, { onClose } = {}) {
  let isOpen = false;
  let writing = false;
  let letters = [];
  let pending = null;           // strokes of the letter still being written
  let joinTimer = 0;            // runs while the finger is up; when it fires the letter is done
  let savedThemeColor = null;

  const canvas = h('canvas.pk__trace', { 'aria-hidden': 'true' });
  const ctx = canvas.getContext('2d');
  const dot = h('span.pk__dot', { 'aria-hidden': 'true' });
  const root = h('div.pk', { hidden: true, role: 'application', 'aria-label': 'Pocket writing' }, canvas, dot);
  document.body.append(root);

  // ───────── trace ─────────
  let dpr = 1;
  function fit() {
    dpr = window.devicePixelRatio || 1;
    const r = root.getBoundingClientRect();
    canvas.width = Math.max(1, Math.round(r.width * dpr));
    canvas.height = Math.max(1, Math.round(r.height * dpr));
    clearTrace();
  }
  const clearTrace = () => ctx.clearRect(0, 0, canvas.width, canvas.height);
  function traceSeg(a, b) {
    ctx.strokeStyle = '#262626';
    ctx.lineWidth = 6 * dpr;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(a.x * dpr, a.y * dpr);
    ctx.lineTo(b.x * dpr, b.y * dpr);
    ctx.stroke();
  }
  const paintDot = () => { dot.dataset.state = writing ? 'on' : 'off'; };

  // ───────── gestures ─────────
  const pointers = new Map();   // pointerId -> { pts, x0, y0, t0, travel, multi }
  let holdTimer = 0;            // one finger held still
  let twoTimer = 0;             // two fingers held
  let twoStart = 0;             // when the second finger landed (0 = no two-finger gesture)
  let twoMoved = false;
  let consumed = false;         // the current touch already did something (hold / exit)

  const pt = (e) => {
    const r = root.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const clearHold = () => { clearTimeout(holdTimer); holdTimer = 0; };
  const clearTwo = () => { clearTimeout(twoTimer); twoTimer = 0; };
  const clearJoin = () => { clearTimeout(joinTimer); joinTimer = 0; };
  const armJoin = () => { clearJoin(); joinTimer = setTimeout(() => commitLetter(), JOIN_MS); };

  // The letter being written is done: keep it, buzz, wipe the trace.
  function commitLetter({ quiet = false } = {}) {
    clearJoin();
    if (!pending) return;
    letters.push({ strokes: pending });
    pending = null;
    clearTrace();
    if (!quiet) buzz('penLetter');
  }
  const dropPending = () => { clearJoin(); pending = null; };

  root.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { root.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
    const p = pt(e);
    if (pointers.size === 0) { consumed = false; twoStart = 0; twoMoved = false; }
    pointers.set(e.pointerId, { pts: [p], x0: p.x, y0: p.y, t0: performance.now(), travel: 0, multi: pointers.size > 0 });
    clearJoin(); // a finger is down: the letter can't be done yet
    if (pointers.size === 1) {
      if (writing && !pending) clearTrace();
      holdTimer = setTimeout(onHold, HOLD_MS);
    } else if (pointers.size === 2) {
      clearHold();
      for (const v of pointers.values()) v.multi = true;
      twoStart = performance.now();
      twoTimer = setTimeout(() => { twoTimer = 0; consumed = true; close(); }, HOLD_MS);
    } else {
      clearHold(); clearTwo(); consumed = true; // 3+ fingers: ignore this touch
    }
  });

  root.addEventListener('pointermove', (e) => {
    const s = pointers.get(e.pointerId);
    if (!s) return;
    const evs = e.getCoalescedEvents?.() || [];
    for (const ev of evs.length ? evs : [e]) {
      const p = pt(ev);
      const last = s.pts[s.pts.length - 1];
      if (Math.hypot(p.x - last.x, p.y - last.y) < 1.5) continue;
      s.travel = Math.max(s.travel, Math.hypot(p.x - s.x0, p.y - s.y0));
      if (writing && !s.multi && !consumed) traceSeg(last, p);
      s.pts.push(p);
    }
    if (s.travel >= MOVE_PX) {
      clearHold();
      if (s.multi) { twoMoved = true; clearTwo(); }
    }
  });

  const release = (e, cancelled) => {
    const s = pointers.get(e.pointerId);
    if (!s) return;
    pointers.delete(e.pointerId);
    if (pointers.size === 0) { clearHold(); clearTwo(); }
    handleRelease(s, cancelled);
    // Last finger up with a letter still open: start its countdown.
    if (writing && pending && pointers.size === 0) armJoin();
  };
  function handleRelease(s, cancelled) {
    if (cancelled || consumed) return;
    if (s.multi) {
      clearTwo(); // the exit hold needs both fingers down the whole time
      // Two-finger tap: both lifted quickly without moving.
      if (pointers.size === 0 && twoStart && !twoMoved && performance.now() - twoStart <= TWO_TAP_MS && writing) undo();
      return;
    }
    clearHold();
    if (!writing) return;
    const kind = classifyRelease({ ms: performance.now() - s.t0, travel: s.travel });
    if (kind === 'letter' || (kind === 'tap' && pending)) {
      // A stroke, or a dot on the letter still open (i, j, !, ?).
      (pending ||= []).push(packStroke(s.pts));
    } else if (kind === 'tap') {
      if (letters.length && !letters[letters.length - 1].space) { letters.push({ space: true }); buzz('penSpace'); }
    } else {
      commitLetter();
    }
  }
  root.addEventListener('pointerup', (e) => release(e, false));
  root.addEventListener('pointercancel', (e) => release(e, true));
  root.addEventListener('contextmenu', (e) => e.preventDefault());

  function onHold() {
    holdTimer = 0;
    if (pointers.size !== 1) return;
    consumed = true;
    if (writing) stopAndPrint();
    else start();
  }

  function start() {
    writing = true;
    letters = [];
    dropPending();
    clearTrace();
    paintDot();
    buzz('penStart');
    log('pocket', 'writing started');
  }

  function undo() {
    if (pending) { dropPending(); clearTrace(); buzz('penUndo'); return; }
    if (!letters.length) { buzz('failed'); return; }
    letters.pop();
    clearTrace();
    buzz('penUndo');
  }

  async function stopAndPrint() {
    commitLetter({ quiet: true }); // the stop buzz says it all
    writing = false;
    paintDot();
    clearTrace();
    const content = { kind: 'strokes', dir: settings.get('pocketDir'), size: settings.get('pocketSize'), letters };
    letters = [];
    const n = letterCount(content.letters);
    if (!n) { log('pocket', 'stopped with no letters'); buzz('failed'); return; }
    log('pocket', `stopped: printing ${n} letter${n === 1 ? '' : 's'} (${content.dir})`);
    try {
      const job = await ctl.send(content); // buzzes 'sent'
      if (!job && settings.get('role') !== 'remote') throw new Error('the print wasn’t queued');
    } catch (e) {
      log('pocket', `not printed: ${e.message}`, 'warn');
      buzz('failed');
    }
  }

  // ───────── shell ─────────
  function onPop() { if (isOpen) history.pushState({ periPocket: true }, ''); }
  function setThemeColor(c) {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) return;
    if (savedThemeColor == null) savedThemeColor = meta.content;
    meta.content = c;
  }

  function open() {
    if (isOpen) return;
    isOpen = true;
    writing = false;
    letters = [];
    dropPending();
    root.hidden = false;
    document.documentElement.dataset.pocket = 'true';
    setThemeColor('#000000');
    fit();
    paintDot();
    history.pushState({ periPocket: true }, '');
    window.addEventListener('popstate', onPop);
    window.addEventListener('resize', fit);
    log('pocket', 'pocket writing opened');
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    writing = false;
    letters = [];
    dropPending();
    pointers.clear();
    clearHold(); clearTwo();
    root.hidden = true;
    delete document.documentElement.dataset.pocket;
    window.removeEventListener('popstate', onPop);
    window.removeEventListener('resize', fit);
    if (savedThemeColor != null) { document.querySelector('meta[name="theme-color"]').content = savedThemeColor; savedThemeColor = null; }
    buzz('back');
    log('pocket', 'pocket writing closed');
    onClose?.();
  }

  return { el: root, open, close, get isOpen() { return isOpen; } };
}
