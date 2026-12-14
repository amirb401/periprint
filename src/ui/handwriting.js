// "My handwriting" glue for the UI: storage, import/export and thin wrappers
// around the engine module src/handwriting.js (normaliseSample, addSample,
// missingChars, renderHandwriting, glyphSetBytes). Format (owned by the
// engine): { v: 1, glyphs: { '7': [sample, ...], ... } }.
//
// Stored in the core store (IndexedDB, key 'handwriting.v1') with a
// localStorage copy when it fits (< 150 KB).

const KEY = 'handwriting.v1';
const LS_KEY = 'periprint.handwriting.v1';
export const LIMIT_BYTES = 150 * 1024;
export const SAMPLES_PER_CHAR = 3;
export const GUIDES = { cap: 0.1, base: 0.8 };

// Local fallback; the engine's handwriting.CHARSETS wins when it exists.
export const CHARSETS = {
  hebrew: { label: 'Hebrew א–ת', chars: 'אבגדהוזחטיכךלמםנןסעפףצץקרשת', rtl: true },
  digits: { label: 'Digits 0–9', chars: '0123456789' },
  caps: { label: 'Capitals A–Z', chars: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' },
  lower: { label: 'Lowercase a–z', chars: 'abcdefghijklmnopqrstuvwxyz' },
  both: { label: 'Digits + capitals', chars: '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ' },
  custom: { label: 'Custom', chars: '' },
};
// Hebrew final forms get a spoken label in the recorder grid.
export const CHAR_LABELS = { 'ך': 'כ סופית', 'ם': 'מ סופית', 'ן': 'נ סופית', 'ף': 'פ סופית', 'ץ': 'צ סופית' };
const HEB = /[\u0590-\u05FF]/;

// Character sets offered in the recorder: engine sets (any of string |
// array | {label, chars}) merged over the local ones; 'custom' stays last.
export function charsets() {
  const out = {};
  const src = HW?.CHARSETS && typeof HW.CHARSETS === 'object' ? HW.CHARSETS : null;
  if (src) {
    for (const [k, v] of Object.entries(src)) {
      const chars = Array.isArray(v) ? v.join('') : typeof v === 'string' ? v : Array.isArray(v?.chars) ? v.chars.join('') : v?.chars || '';
      if (!chars) continue;
      out[k] = { label: v?.label || CHARSETS[k]?.label || k, chars, rtl: v?.rtl ?? HEB.test(chars) };
    }
  }
  for (const [k, v] of Object.entries(CHARSETS)) if (!out[k] && k !== 'custom') out[k] = v;
  out.custom = CHARSETS.custom;
  return out;
}

let HW = null;      // engine module src/handwriting.js
let storeRef = null;
let current = null;
const listeners = new Set();

export function bindHandwriting(mod) {
  HW = mod || null;
  if (HW?.BASELINE != null) GUIDES.base = HW.BASELINE;
  if (HW?.CAPLINE != null) GUIDES.cap = HW.CAPLINE;
}
export const handwritingAvailable = () => !!HW?.renderHandwriting;

export const glyphSet = () => current;
export const onGlyphs = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const notify = () => { for (const fn of listeners) fn(current); };

export const emptySet = () => (HW?.emptyGlyphSet ? HW.emptyGlyphSet() : { v: 1, glyphs: {} });
export const isValidSet = (o) => !!o && o.v === 1 && !!o.glyphs && typeof o.glyphs === 'object';
export const countFor = (set, ch) => set?.glyphs?.[ch]?.length || 0;
export const setSize = (set) => (set ? Object.values(set.glyphs).filter((s) => s?.length).length : 0);
export const setBytes = (set) => (HW?.glyphSetBytes ? HW.glyphSetBytes(set) : JSON.stringify(set || {}).length);

export function missingChars(text, set) {
  if (HW?.missingChars) return HW.missingChars(text, set);
  const out = [];
  for (const ch of new Set(Array.from(text || ''))) if (ch.trim() && !countFor(set, ch) && !countFor(set, ch.toUpperCase())) out.push(ch);
  return out;
}

// Pointer strokes in pad pixels -> new set with the sample added (or null).
export function withSample(set, ch, rawStrokes, padBox) {
  if (!HW?.normaliseSample) throw new Error('Handwriting engine unavailable');
  const sample = HW.normaliseSample(rawStrokes, padBox);
  if (!sample) return null;
  return HW.addSample(set || emptySet(), ch, sample, SAMPLES_PER_CHAR);
}

export function renderHandwriting(text, W, set, opts) {
  if (!HW?.renderHandwriting) throw new Error('Handwriting engine unavailable');
  return HW.renderHandwriting(text, W, set, opts);
}

// ───────────────────────── storage ─────────────────────────
export async function loadGlyphs(store) {
  storeRef = store || null;
  let set = null;
  try { if (storeRef?.get && storeRef.kind !== 'memory') set = await storeRef.get(KEY); } catch { set = null; }
  if (!isValidSet(set)) {
    try { set = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch { set = null; }
  }
  current = isValidSet(set) && setSize(set) ? set : null;
  notify();
  return current;
}

// Returns true if it was persisted somewhere that survives a reload.
export async function saveGlyphs(set) {
  current = set && setSize(set) ? set : null;
  notify();
  if (!current) { await deleteGlyphs(); return true; }
  let saved = false;
  try { if (storeRef?.set && storeRef.kind !== 'memory') { await storeRef.set(KEY, current); saved = true; } } catch { saved = false; }
  try {
    const json = JSON.stringify(current);
    if (json.length < LIMIT_BYTES) { localStorage.setItem(LS_KEY, json); saved = true; } else localStorage.removeItem(LS_KEY);
  } catch { /* quota / private mode */ }
  return saved;
}

export async function deleteGlyphs() {
  current = null;
  notify();
  try { await storeRef?.delete?.(KEY); } catch { /* ignore */ }
  try { localStorage.removeItem(LS_KEY); } catch { /* ignore */ }
}

export const exportJson = (set) => JSON.stringify({ kind: 'periprint-handwriting', ...set });

export function importJson(text) {
  let o;
  try { o = JSON.parse(text); } catch { throw new Error('That file isn’t valid JSON'); }
  if (!isValidSet(o)) throw new Error('Not a PeriPrint handwriting file');
  const glyphs = {};
  const okPt = (p) => Array.isArray(p) && p.length >= 2 && p.every(Number.isFinite);
  for (const [ch, samples] of Object.entries(o.glyphs)) {
    if (Array.from(ch).length !== 1 || !Array.isArray(samples)) continue;
    const ok = samples.filter((s) => Number.isFinite(s?.w) && Array.isArray(s.strokes) && s.strokes.every((st) => Array.isArray(st) && st.every(okPt)));
    if (ok.length) glyphs[ch] = ok.slice(-SAMPLES_PER_CHAR);
  }
  const set = { v: 1, glyphs };
  if (!setSize(set)) throw new Error('That file has no characters in it');
  if (setBytes(set) > LIMIT_BYTES) throw new Error('That handwriting file is too large (over 150 KB)');
  return set;
}
