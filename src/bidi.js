// Minimal bidi (UAX#9 essentials) + grapheme + script helpers. Pure, DOM-free,
// Node-testable (tests/bidi.test.mjs).
//
// Why: the Sharpie renderer and the handwriting composer place glyphs ONE BY
// ONE, left to right. Feeding them logical order prints Hebrew backwards. This
// module turns a logical line into VISUAL order (leftmost cluster first):
//   - paragraph direction from the first strong char (or opts.direction)
//   - RTL runs reversed; European numbers (incl. 3.14, 12:30, 1,000, 1-2) stay
//     LTR inside RTL; neutrals (spaces, punctuation) take the surrounding
//     direction, else the paragraph direction
//   - mirrored brackets ()[]{}<>«» swapped when they end up in an RTL run
//   - grapheme clusters (base + niqqud/dagesh/marks) are never split
// Not covered (not needed for predictions): explicit embeddings/isolates
// (LRE/RLE/LRI…), Arabic-number (AN) subtleties beyond treating them like EN,
// and Arabic joining.

// ---------- graphemes ----------
let segmenter = null;
try {
  if (typeof Intl !== 'undefined' && Intl.Segmenter) segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
} catch { segmenter = null; }

const MARK_RE = /\p{M}/u;
/** Fallback splitter: code points, with combining marks / ZWJ / variation selectors kept attached. */
export function graphemesFallback(str) {
  const out = [];
  for (const ch of String(str ?? '')) {
    const prev = out[out.length - 1];
    if (prev !== undefined && (MARK_RE.test(ch) || ch === '‍' || (ch >= '︀' && ch <= '️') || prev.endsWith('‍'))) {
      out[out.length - 1] = prev + ch;
    } else out.push(ch);
  }
  return out;
}
/** Grapheme clusters (Intl.Segmenter when available). */
export function graphemes(str) {
  const s = String(str ?? '');
  if (segmenter) return Array.from(segmenter.segment(s), (x) => x.segment);
  return graphemesFallback(s);
}

// ---------- bidi classes ----------
const ET_SET = new Set([0x23, 0x24, 0x25, 0xa2, 0xa3, 0xa5, 0xb0, 0x2030, 0x20aa, 0x20ac, 0x2032, 0x2033]);
const CS_SET = new Set([0x2c, 0x2e, 0x2f, 0x3a, 0xa0]);
/** Simplified bidi class of a code point: L R EN ES CS ET WS NSM ON. */
export function bidiClass(cp) {
  if (cp >= 0x30 && cp <= 0x39) return 'EN';
  if ((cp >= 0x660 && cp <= 0x669) || (cp >= 0x6f0 && cp <= 0x6f9)) return 'EN'; // AN treated as EN
  const ch = String.fromCodePoint(cp);
  if (MARK_RE.test(ch)) return 'NSM';
  if (cp === 0x2b || cp === 0x2d || cp === 0x2212) return 'ES';
  if (CS_SET.has(cp)) return 'CS';
  if (ET_SET.has(cp)) return 'ET';
  if (cp === 0x20 || cp === 0x09 || cp === 0x3000 || (cp >= 0x2000 && cp <= 0x200a)) return 'WS';
  if ((cp >= 0x0590 && cp <= 0x08ff) || (cp >= 0xfb1d && cp <= 0xfdff) || (cp >= 0xfe70 && cp <= 0xfeff)) {
    return /\p{L}|\p{Lo}/u.test(ch) || (cp >= 0x05be && cp <= 0x05f4) ? 'R' : 'ON';
  }
  if (/\p{L}/u.test(ch)) return 'L';
  return 'ON';
}
const clusterClass = (g) => {
  const c = bidiClass(g.codePointAt(0));
  return c === 'NSM' ? 'ON' : c; // lone mark: neutral
};

/** 'rtl' | 'ltr' from the first strong character (default 'ltr'), or the explicit direction. */
export function paragraphDirection(text, direction = 'auto') {
  if (direction === 'rtl' || direction === 'ltr') return direction;
  for (const ch of String(text ?? '')) {
    const c = bidiClass(ch.codePointAt(0));
    if (c === 'R') return 'rtl';
    if (c === 'L') return 'ltr';
  }
  return 'ltr';
}

const MIRROR = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<', '«': '»', '»': '«', '‹': '›', '›': '‹' };

/**
 * Visual order of ONE line (no newlines).
 * @returns {{ direction: 'rtl'|'ltr', items: { g, logical, level, rtl, glyph }[], text: string }}
 *   items left→right; `g` = logical cluster, `glyph` = what to draw (mirrored
 *   bracket in RTL), `logical` = index in the logical cluster array.
 *   `text` = the glyphs joined (visual string).
 */
export function visualOrder(line, { direction = 'auto' } = {}) {
  const g = graphemes(String(line ?? '').replace(/[\r\n]/g, ''));
  const dir = paragraphDirection(g.join(''), direction);
  const para = dir === 'rtl' ? 1 : 0;
  const sor = para ? 'R' : 'L';
  const n = g.length;
  const t = g.map(clusterClass);

  // W4: a single ES/CS between two ENs joins the number.
  for (let i = 1; i < n - 1; i++) if ((t[i] === 'ES' || t[i] === 'CS') && t[i - 1] === 'EN' && t[i + 1] === 'EN') t[i] = 'EN';
  // W5: ET sequences adjacent to EN become EN.
  for (let i = 0; i < n; i++) {
    if (t[i] !== 'ET') continue;
    let j = i; while (j < n && t[j] === 'ET') j++;
    if ((i > 0 && t[i - 1] === 'EN') || (j < n && t[j] === 'EN')) for (let k = i; k < j; k++) t[k] = 'EN';
    i = j - 1;
  }
  // W6: leftover separators/terminators are neutral.
  for (let i = 0; i < n; i++) if (t[i] === 'ES' || t[i] === 'CS' || t[i] === 'ET') t[i] = 'ON';
  // W7: EN after L (or sor L) is L.
  let last = sor;
  for (let i = 0; i < n; i++) {
    if (t[i] === 'L' || t[i] === 'R') last = t[i];
    else if (t[i] === 'EN' && last === 'L') t[i] = 'L';
  }
  // N1/N2: neutral runs take the direction of matching neighbours (EN counts as R), else the paragraph's.
  const strongOf = (c) => (c === 'L' ? 'L' : c === 'R' || c === 'EN' ? 'R' : null);
  for (let i = 0; i < n; i++) {
    if (t[i] !== 'ON' && t[i] !== 'WS') continue;
    let j = i; while (j < n && (t[j] === 'ON' || t[j] === 'WS')) j++;
    const before = i > 0 ? strongOf(t[i - 1]) : sor;
    const after = j < n ? strongOf(t[j]) : sor;
    const res = before && before === after ? before : sor;
    for (let k = i; k < j; k++) t[k] = res === 'R' ? 'Rn' : 'Ln'; // resolved neutral (keeps WS info below)
    i = j - 1;
  }
  // I1/I2: levels.
  const lv = new Array(n);
  for (let i = 0; i < n; i++) {
    const c = t[i];
    const isR = c === 'R' || c === 'Rn', isL = c === 'L' || c === 'Ln';
    if (para === 0) lv[i] = isR ? 1 : c === 'EN' ? 2 : 0;
    else lv[i] = isL ? 2 : c === 'EN' ? 2 : 1;
  }
  // L1: trailing whitespace goes to the paragraph level.
  for (let i = n - 1; i >= 0 && clusterClass(g[i]) === 'WS'; i--) lv[i] = para;
  // L2: reverse runs from the highest level down to the lowest odd level.
  const order = g.map((_, i) => i);
  const maxLv = Math.max(0, ...lv);
  const minOdd = Math.min(...lv.filter((v) => v % 2 === 1), Infinity);
  for (let L = maxLv; L >= (minOdd === Infinity ? maxLv + 1 : minOdd); L--) {
    for (let i = 0; i < n; i++) {
      if (lv[order[i]] < L) continue;
      let j = i; while (j < n && lv[order[j]] >= L) j++;
      order.splice(i, j - i, ...order.slice(i, j).reverse());
      i = j - 1;
    }
  }
  const items = order.map((i) => {
    const rtl = lv[i] % 2 === 1;
    return { g: g[i], logical: i, level: lv[i], rtl, glyph: rtl && MIRROR[g[i]] ? MIRROR[g[i]] : g[i] };
  });
  return { direction: dir, items, text: items.map((x) => x.glyph).join('') };
}

/** Visual string of a (possibly multi-line) text; each line is its own paragraph. */
export const visualString = (text, opts) => String(text ?? '').split('\n').map((l) => visualOrder(l, opts).text).join('\n');

// ---------- scripts ----------
/** 'hebrew' | 'arabic' | 'latin' | 'digit' | 'common' (spaces, punctuation, symbols) | 'other' */
export function scriptOf(grapheme) {
  const cp = String(grapheme ?? '').codePointAt(0);
  if (cp === undefined) return 'common';
  if ((cp >= 0x0590 && cp <= 0x05ff) || (cp >= 0xfb1d && cp <= 0xfb4f)) return 'hebrew';
  if ((cp >= 0x0600 && cp <= 0x06ff) || (cp >= 0x0750 && cp <= 0x077f) || (cp >= 0xfb50 && cp <= 0xfeff)) return 'arabic';
  if (cp >= 0x30 && cp <= 0x39) return 'digit';
  const ch = String.fromCodePoint(cp);
  if (/\p{Script=Latin}/u.test(ch)) return 'latin';
  if (/\p{L}/u.test(ch)) return 'other';
  return 'common';
}
const SCRIPT_ORDER = ['hebrew', 'latin', 'digit', 'arabic', 'other'];
/** Scripts present in `text` (no 'common'), in a fixed order, e.g. ['hebrew','digit']. */
export function detectScripts(text) {
  const found = new Set();
  for (const g of graphemes(text)) { const s = scriptOf(g); if (s !== 'common') found.add(s); }
  return SCRIPT_ORDER.filter((s) => found.has(s));
}
