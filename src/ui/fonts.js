// Font catalog for the Look section and the renderer.
//
// Source of truth: render.js FONT_CATALOG
//   { key, label, family (CSS stack for renderText), cssFamily (@font-face
//     name, null = system font), file, weight, faceWeight?, recommendedSizePct }
// We generate the @font-face rules from it (adding a font is a render.js
// change only), preload the active face, and pass { font: family,
// fontWeight: weight } to renderText. FALLBACK_CATALOG is only used if
// render.js fails to provide one.

export const FALLBACK_CATALOG = [
  { key: 'marker', label: 'Permanent Marker', family: '"Permanent Marker", cursive', cssFamily: 'Permanent Marker', file: 'fonts/PermanentMarker.ttf', weight: '400', recommendedSizePct: 56 },
  { key: 'clean', label: 'Clean (Arial)', family: 'Arial, Helvetica, sans-serif', cssFamily: null, file: null, weight: '700', recommendedSizePct: 58 },
];

let catalog = FALLBACK_CATALOG;
let defaultKey = 'gloria';
let injected = false;

export function initFonts(render) {
  if (Array.isArray(render?.FONT_CATALOG) && render.FONT_CATALOG.length) catalog = render.FONT_CATALOG;
  if (render?.DEFAULT_FONT_KEY) defaultKey = render.DEFAULT_FONT_KEY;
  R = render || null;
  if (!injected) {
    injected = true;
    const css = catalog.filter((f) => f.file && f.cssFamily).map((f) => {
      const fmt = /\.woff2$/.test(f.file) ? 'woff2' : /\.woff$/.test(f.file) ? 'woff' : 'truetype';
      return `@font-face{font-family:"${f.cssFamily}";src:url("${f.file}") format("${fmt}");font-weight:${f.faceWeight ?? f.weight};font-display:swap;}`;
    }).join('\n');
    const style = document.createElement('style');
    style.id = 'font-faces';
    style.textContent = css;
    document.head.append(style);
  }
  return catalog;
}

export const fontCatalog = () => catalog;
export const fontById = (key) => catalog.find((f) => f.key === key) || catalog.find((f) => f.key === defaultKey) || catalog[0];
// Effective pen thickness: the user's value, else the font's own default.
export const strokeFor = (s) => (Number(s.strokePct) > 0 ? Number(s.strokePct) : fontById(s.font).defaultStrokePct || 100);

// Start fetching a face now (the active one at boot, or one just picked).
// document.fonts.load fetches immediately and, unlike a late <link
// rel=preload>, never triggers an "unused preload" warning.
export function preloadFont(key) { return fontReady(key); }

export function fontReady(key) {
  const f = fontById(key);
  if (!f?.cssFamily || !document.fonts?.load) return Promise.resolve();
  return document.fonts.load(`${f.weight} 64px "${f.cssFamily}"`).catch(() => {});
}

// The first render per font measures its stroke width (~0.6 s, then cached).
// Pay that while idle — at boot and whenever the font changes — never on Send.
const warmed = new Set();
export function warmFont(render, key) {
  const f = fontById(key);
  if (!render?.renderText || warmed.has(f.key)) return;
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 200));
  fontReady(f.key).then(() => idle(() => {
    if (warmed.has(f.key)) return;
    warmed.add(f.key);
    try { render.renderText('0', 384, { font: f.family, fontWeight: f.weight, style: 'sharpie', trim: true, paddingPct: 0 }); } catch { warmed.delete(f.key); }
  }, { timeout: 3000 }));
}

// ───────── Scripts (Hebrew) ─────────
// render.js is adding FONT_CATALOG[i].scripts, detectScripts(text) and
// fallbackFor(fontKey, script); all feature-detected here.
export const HEBREW_RE = /[֐-׿יִ-ﭏ]/;
export const hasHebrew = (text) => HEBREW_RE.test(String(text || ''));
let R = null;
export function bindRender(render) { R = render || null; }

const isHebrewTag = (s) => /^(he|heb|hebr|hebrew)$/i.test(String(s));
export function textScripts(text) {
  if (R?.detectScripts) {
    try {
      const r = R.detectScripts(String(text || ''));
      const list = r instanceof Set ? [...r] : Array.isArray(r) ? r : r && typeof r === 'object' ? Object.keys(r).filter((k) => r[k]) : [];
      return list.map((s) => (isHebrewTag(s) ? 'hebrew' : String(s).toLowerCase()));
    } catch { /* fall back */ }
  }
  const out = [];
  if (hasHebrew(text)) out.push('hebrew');
  if (/[A-Za-z]/.test(text || '')) out.push('latin');
  return out;
}
// null = the catalog doesn't say yet.
export function fontSupportsHebrew(f) {
  if (!Array.isArray(f?.scripts)) return null;
  return f.scripts.some(isHebrewTag);
}
// The face Hebrew letters fall back to when `f` has none.
export function hebrewFallback(f) {
  if (R?.fallbackFor) {
    try {
      const r = R.fallbackFor(f.key, 'hebrew') ?? R.fallbackFor(f.key, 'Hebr');
      const fb = typeof r === 'string' ? catalog.find((c) => c.key === r) || { label: r } : r;
      if (fb?.label) return fb;
    } catch { /* fall back */ }
  }
  return catalog.find((c) => fontSupportsHebrew(c)) || null;
}
