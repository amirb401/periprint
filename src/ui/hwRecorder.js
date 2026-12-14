// "My handwriting" recorder: a full-screen sheet with a lined pad. Each
// character is written SAMPLES_PER_CHAR times; every kept sample is saved
// straight away (closing the sheet loses nothing).
import { h, icon, toast } from './dom.js';
import { settings } from './settings.js';
import { openSheet } from './sheet.js';
import { createSlip } from './preview.js';
import {
  charsets, CHAR_LABELS, GUIDES, SAMPLES_PER_CHAR, LIMIT_BYTES, glyphSet, saveGlyphs, deleteGlyphs, withSample,
  exportJson, importJson, renderHandwriting, setSize, setBytes, countFor, handwritingAvailable,
} from './handwriting.js';

const PEN = 0.06; // on-pad pen width, in pad heights (display only)

function charsFor() {
  const k = settings.get('hwCharset');
  if (k === 'custom') return [...new Set([...String(settings.get('hwCustom') || '')].filter((c) => c.trim()))];
  const sets = charsets();
  return [...(sets[k] || sets.digits).chars];
}
const HEB = /[\u0590-\u05FF]/;
const isRtl = (chars) => chars.some((c) => HEB.test(c));

export function openHandwriting(ctl) {
  let chars = charsFor();
  let sel = null; // { ch }
  let strokes = [], redo = [], live = null;

  // ───── charset ─────
  const setSel = h('select.select', { id: 'hw-charset', name: 'hwCharset' },
    Object.entries(charsets()).map(([k, c]) => h('option', { value: k }, c.label)));
  setSel.addEventListener('change', () => settings.set('hwCharset', setSel.value));
  const customIn = h('input.text-field', { type: 'text', name: 'hwCustom', 'aria-label': 'Custom characters', placeholder: 'e.g. ♥♠?!', autocomplete: 'off', autocapitalize: 'off', dir: 'auto', maxlength: 60 });
  customIn.value = settings.get('hwCustom') || '';
  customIn.addEventListener('input', () => settings.set('hwCustom', customIn.value));

  // ───── progress grid ─────
  const grid = h('div.hw-grid', { role: 'list', 'aria-label': 'Characters to record' });
  const count = (ch) => countFor(glyphSet(), ch);

  // ───── pad ─────
  const guides = h('canvas.hw-pad__guides', { 'aria-hidden': 'true' });
  const ink = h('canvas.hw-pad__ink', { 'aria-label': 'Writing pad' });
  const ghost = h('span.hw-pad__ghost', { 'aria-hidden': 'true' });
  const pad = h('div.hw-pad', guides, ghost, ink);
  const prompt = h('p.hw-prompt', { 'aria-live': 'polite' });
  const undoBtn = h('button.btn', { type: 'button', 'aria-label': 'Undo', on: { click: () => { if (strokes.length) { redo.push(strokes.pop()); drawInk(); } } } }, icon('undo'), h('span', 'Undo'));
  const redoBtn = h('button.btn', { type: 'button', 'aria-label': 'Redo', on: { click: () => { if (redo.length) { strokes.push(redo.pop()); drawInk(); } } } }, h('span', 'Redo'));
  const clearBtn = h('button.btn.btn--quiet', { type: 'button', on: { click: () => { if (strokes.length) { redo = []; strokes = []; drawInk(); } } } }, 'Clear');
  const keepBtn = h('button.btn.btn--primary', { type: 'button', on: { click: keep } }, 'Keep');

  let H = 240, Wd = 240, dpr = 1;
  function sizePad() {
    const r = pad.getBoundingClientRect();
    Wd = Math.max(160, Math.round(r.width)); H = Math.max(160, Math.round(r.height));
    dpr = Math.min(2, window.devicePixelRatio || 1);
    for (const c of [guides, ink]) { c.width = Wd * dpr; c.height = H * dpr; }
    const g = guides.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, Wd, H);
    g.strokeStyle = 'rgba(38,34,30,0.55)'; g.lineWidth = 1.5;
    g.beginPath(); g.moveTo(0, GUIDES.base * H); g.lineTo(Wd, GUIDES.base * H); g.stroke();
    g.setLineDash([6, 6]); g.strokeStyle = 'rgba(38,34,30,0.35)';
    g.beginPath(); g.moveTo(0, GUIDES.cap * H); g.lineTo(Wd, GUIDES.cap * H); g.stroke();
    ghost.style.fontSize = `${(GUIDES.base - GUIDES.cap) * H * 1.2}px`;
    ghost.style.top = `${GUIDES.base * H}px`;
    drawInk();
  }
  function drawInk() {
    const x = ink.getContext('2d');
    x.setTransform(dpr, 0, 0, dpr, 0, 0);
    x.clearRect(0, 0, Wd, H);
    x.strokeStyle = '#26221e'; x.fillStyle = '#26221e';
    x.lineCap = 'round'; x.lineJoin = 'round'; x.lineWidth = PEN * H;
    for (const st of live ? [...strokes, live] : strokes) {
      x.beginPath();
      if (st.length === 1) { x.arc(st[0][0], st[0][1], (PEN * H) / 2, 0, Math.PI * 2); x.fill(); continue; }
      x.moveTo(st[0][0], st[0][1]);
      for (let i = 1; i < st.length; i++) x.lineTo(st[i][0], st[i][1]);
      x.stroke();
    }
    undoBtn.disabled = !strokes.length;
    redoBtn.disabled = !redo.length;
    clearBtn.disabled = !strokes.length;
    keepBtn.disabled = !strokes.length || !sel;
    ghost.hidden = !!(strokes.length || live);
  }
  // Pad pixels + pressure (normaliseSample scales by the pad height).
  const pt = (e) => { const r = ink.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top, e.pressure || 0.5]; };
  ink.addEventListener('pointerdown', (e) => {
    if (!sel) return;
    e.preventDefault();
    try { ink.setPointerCapture(e.pointerId); } catch { /* synthetic events */ }
    live = [pt(e)]; redo = []; drawInk();
  });
  ink.addEventListener('pointermove', (e) => {
    if (!live) return;
    const evs = e.getCoalescedEvents?.() || [];
    for (const ev of evs.length ? evs : [e]) live.push(pt(ev));
    drawInk();
  });
  const end = () => { if (!live) return; strokes.push(live); live = null; drawInk(); };
  ink.addEventListener('pointerup', end);
  ink.addEventListener('pointercancel', end);
  ink.addEventListener('lostpointercapture', end);

  function select(ch) {
    sel = { ch };
    strokes = []; redo = []; live = null;
    paint();
  }
  function nextMissing(after) {
    const start = after ? chars.indexOf(after) + 1 : 0;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[(start + i) % chars.length];
      if (count(ch) < SAMPLES_PER_CHAR) return ch;
    }
    return null;
  }
  async function keep() {
    if (!sel || !strokes.length) return;
    let set;
    try { set = withSample(glyphSet(), sel.ch, strokes, { width: Wd, height: H }); } catch (e) { toast(e.message, 'err'); return; }
    if (!set) return;
    if (setBytes(set) > LIMIT_BYTES) { toast('Your handwriting set is full (150 KB). Delete a character or use fewer.', 'err'); return; }
    const ok = await saveGlyphs(set);
    if (!ok) toast('Saved for this session only: storage is full or unavailable', 'err');
    const ch = sel.ch;
    if (count(ch) < SAMPLES_PER_CHAR) select(ch);
    else { const n = nextMissing(ch); if (n) select(n); else { sel = null; strokes = []; toast('All characters recorded', 'ok'); paint(); } }
  }

  // ───── preview / files ─────
  const slip = createSlip();
  const previewHost = h('div.hw-preview', slip.el);
  function paintPreview() {
    const set = glyphSet();
    if (!set || !setSize(set)) { slip.show(null); return; }
    const has = (c) => countFor(set, c) > 0;
    const words = [];
    if ([...'אהבה'].some(has)) words.push('אהבה', 'שלום 123');
    else if ([...'1234'].some(has)) words.push('1234');
    if ([...'LOVE'].some(has)) words.push('LOVE');
    if (!words.length) words.push(Object.keys(set.glyphs).slice(0, 5).join(''));
    try {
      const c = renderHandwriting(words.join('\n'), 384, set, { orientation: 'upright', sizePct: 80, paddingPct: 0, trim: true, seed: (Date.now() & 0xffff) + 1, dotsPerMm: 8 });
      slip.show(c, { orientation: 'upright', dotsPerMm: 8 });
    } catch (e) { console.warn('handwriting preview failed', e); }
  }
  const fileIn = h('input', { type: 'file', accept: 'application/json,.json', name: 'hwImport', 'aria-label': 'Import handwriting file', hidden: true });
  fileIn.addEventListener('change', async () => {
    const f = fileIn.files?.[0];
    if (!f) return;
    try {
      const set = importJson(await f.text());
      await saveGlyphs(set);
      toast(`Imported ${setSize(set)} characters`, 'ok');
      paint();
    } catch (e) { toast(e.message, 'err'); }
    fileIn.value = '';
  });
  function exportFile() {
    const set = glyphSet();
    if (!set) return;
    const url = URL.createObjectURL(new Blob([exportJson(set)], { type: 'application/json' }));
    const a = h('a', { href: url, download: 'periprint-handwriting.json' });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  const filesRow = h('div.btn-row');
  function paintFiles() {
    const has = !!glyphSet();
    filesRow.replaceChildren(
      h('button.btn', { type: 'button', on: { click: paintPreview } }, 'New variation'),
      has ? h('button.btn', { type: 'button', on: { click: exportFile } }, 'Export') : null,
      h('button.btn', { type: 'button', on: { click: () => fileIn.click() } }, 'Import'),
      has ? h('button.btn.btn--quiet', { type: 'button', on: { click: async () => {
        if (!confirm('Delete your recorded handwriting from this phone?')) return;
        await deleteGlyphs(); sel = null; strokes = []; toast('Handwriting deleted'); paint();
      } } }, 'Delete') : null,
      fileIn);
  }

  function paint() {
    chars = charsFor();
    setSel.value = settings.get('hwCharset') in charsets() ? settings.get('hwCharset') : 'digits';
    const rtl = isRtl(chars);
    grid.dir = rtl ? 'rtl' : 'ltr';
    pad.dataset.rtl = String(!!(sel && HEB.test(sel.ch)) || (!sel && rtl));
    customIn.hidden = settings.get('hwCharset') !== 'custom';
    grid.replaceChildren(...chars.map((ch) => {
      const n = count(ch);
      return h('button.hw-cell', {
        type: 'button', role: 'listitem', dataset: { state: n >= SAMPLES_PER_CHAR ? 'done' : n ? 'part' : 'none', on: String(sel?.ch === ch) },
        'aria-label': `${CHAR_LABELS[ch] || ch}: ${n} of ${SAMPLES_PER_CHAR}`, title: CHAR_LABELS[ch] || null, on: { click: () => select(ch) },
      }, h('span.hw-cell__ch', { lang: HEB.test(ch) ? 'he' : null }, ch), CHAR_LABELS[ch] ? h('span.hw-cell__sub', { lang: 'he' }, 'סופית') : null, h('span.hw-cell__dots', { 'aria-hidden': 'true' }, '●'.repeat(Math.min(n, SAMPLES_PER_CHAR)) + '○'.repeat(Math.max(0, SAMPLES_PER_CHAR - n))));
    }));
    const done = chars.filter((c) => count(c) >= SAMPLES_PER_CHAR).length;
    prompt.textContent = !handwritingAvailable() ? 'The handwriting engine didn’t load, so recording is off.' : sel
      ? `Write ${CHAR_LABELS[sel.ch] ? `${sel.ch} (${CHAR_LABELS[sel.ch]})` : sel.ch}, ${count(sel.ch) >= SAMPLES_PER_CHAR ? `again (replaces the oldest of ${SAMPLES_PER_CHAR})` : `sample ${count(sel.ch) + 1} of ${SAMPLES_PER_CHAR}`}. ${HEB.test(sel.ch) ? 'Sit it on the solid line; letters reach the dashed one (ל goes above, ך ן ף ץ below).' : 'Sit it on the solid line; capitals reach the dashed one.'}`
      : chars.length ? `${done} of ${chars.length} characters done. Tap one to write it.` : 'Type the characters you want to record.';
    ghost.textContent = sel?.ch || '';
    pad.dataset.active = String(!!sel);
    drawInk();
    paintPreview();
    paintFiles();
  }

  const unsub = settings.on(['hwCharset', 'hwCustom'], () => { sel = null; paint(); if (!sel) { const n = nextMissing(); if (n) select(n); } });
  const body = h('div.hw',
    h('div.field', h('label.field__label', { for: 'hw-charset' }, 'Characters'), setSel, customIn),
    grid,
    prompt,
    pad,
    h('div.btn-row.hw-tools', undoBtn, redoBtn, clearBtn, keepBtn),
    h('div.field', h('span.field__label', 'Preview'), previewHost, filesRow));
  const sheet = openSheet({ title: 'My handwriting', body, cls: 'sheet--full', onClose: () => { unsub(); window.removeEventListener('resize', sizePad); } });
  window.addEventListener('resize', sizePad);
  paint();
  requestAnimationFrame(() => { sizePad(); const n = nextMissing(); if (n) select(n); });
  return sheet;
}
