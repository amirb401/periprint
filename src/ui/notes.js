// Notes routine: a full-screen Samsung Notes look-alike for performing solo.
// The performer writes words line by line (an association game) in front of
// the audience; typing "." right after the last word prints that word. The "."
// never appears: it is removed as soon as it is typed.
//
// Look and geometry are ported from SpyBro/Mirroid's Notes skin (measured on an
// S25+ at 1080 px wide; CSS scales every reference px by --nu = width / 1080).
//
// Secret controls:
//  - long-press ⋮ (top right, on either screen) leaves the notes and returns to PeriPrint
//  - the phone's Back button goes note → "All notes" and never leaves the notes
//    (leaving would show PeriPrint to the audience)
//
// Print light: the toolbar's checkbox icon (2nd from left) is empty until a word
// is sent, shows a dot while it prints, and a tick once it's on paper.
import { h } from './dom.js';
import { settings } from './settings.js';
import { log } from './diagnostics.js';
import { buzz } from './haptics.js';
import { lastWord, periodFired, parseDemoNotes, stripTrigger, printMark } from '../integrations/notes.js';

// Line icons traced from the Samsung Notes references (Mirroid NotesIcons), on a 100×100 grid.
const SVG = {
  back: '<path d="M62 18L30 50l32 32" stroke-width="9"/>',
  book: '<rect x="14" y="20" width="72" height="60" rx="6"/><path d="M50 20v60"/>',
  plus: '<path d="M50 15v70M15 50h70"/>',
  more: '<g fill="currentColor" stroke="none"><circle cx="50" cy="20" r="7"/><circle cx="50" cy="50" r="7"/><circle cx="50" cy="80" r="7"/></g>',
  menu: '<path d="M15 25h70M15 50h70M15 75h70" stroke-width="7"/>',
  search: '<circle cx="44" cy="44" r="30"/><path d="M66 66l22 22"/>',
  pdf: '<rect x="20" y="10" width="60" height="80" rx="6"/><path d="M32 62h36M50 50v26" stroke-width="6"/>',
  pen: '<rect x="18" y="18" width="64" height="64" rx="12" stroke-width="7"/><path d="M40 60l34-34" stroke-width="9"/>',
  penCircle: '<circle cx="50" cy="50" r="42" stroke-width="6"/><path d="M35 65l30-30" stroke-width="7"/>',
  // The checkbox is also the print light (see printMark): empty / dot / tick.
  checkbox: '<rect x="18" y="18" width="64" height="64" rx="10"/><circle class="nt-mark-dot" cx="50" cy="50" r="9" fill="currentColor" stroke="none"/><path class="nt-mark-tick" d="M32 52l14 12 24-26"/>',
  textUnder: '<path d="M25 20h50M50 20v48"/><path d="M20 84h60" stroke-width="6"/>',
  textBox: '<rect x="15" y="15" width="70" height="70" rx="10" stroke-width="6"/><path d="M35 35h30M50 35v33" stroke-width="6"/>',
  sparkle: '<path fill="currentColor" stroke="none" d="M45 12Q50 45 82 50Q50 55 45 88Q40 55 8 50Q40 45 45 12Z"/>',
  undo: '<path d="M35 25L15 45l20 20"/><path d="M15 45h47q26 0 26 21q0 19-26 19H45"/>',
};
const nIcon = (name, cls = '') => h(`span.nt-ico${cls ? `.${cls}` : ''}`, {
  'aria-hidden': 'true',
  html: `<svg viewBox="0 0 100 100" fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round" stroke-linejoin="round">${SVG[name]}</svg>`,
});

const LONG_PRESS_MS = 600;
function onLongPress(el, fn) {
  let t = 0;
  const cancel = () => { clearTimeout(t); t = 0; };
  el.addEventListener('pointerdown', () => { cancel(); t = setTimeout(() => { t = 0; fn(); }, LONG_PRESS_MS); });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) el.addEventListener(ev, cancel);
  el.addEventListener('contextmenu', (e) => e.preventDefault());
}

const countLabel = (n) => (n === 1 ? '1 note' : `${n} notes`);
const today = () => {
  const d = new Date();
  return { month: d.toLocaleString('en', { month: 'short' }), label: `${d.toLocaleString('en', { month: 'short' })} ${d.getDate()}` };
};

export function createNotes(ctl, { onClose } = {}) {
  const sessionNotes = [];   // notes written this session (memory only), newest first
  let editing = null;        // null = home, -1 = new note, else index into allNotes()
  let prevBody = '';
  let lastFire = { word: '', at: 0 };
  let isOpen = false;
  let savedThemeColor = null;

  const allNotes = () => [...sessionNotes, ...parseDemoNotes(settings.get('notesDemo'))];

  // ───────── home ─────────
  const homeCount = h('div.nt-home__count');
  const homeMonth = h('div.nt-home__month');
  const grid = h('div.nt-grid');
  const homeMore = h('button.nt-btn', { type: 'button', 'aria-label': 'More options' }, nIcon('more'));
  onLongPress(homeMore, () => close());
  const fab = h('button.nt-fab', { type: 'button', 'aria-label': 'New note', on: { click: () => openEditor(-1) } }, nIcon('pen'));
  const home = h('section.nt-home',
    h('div.nt-home__scroll',
      h('div.nt-home__title', 'All notes'),
      homeCount,
      h('div.nt-home__icons',
        h('button.nt-btn.nt-home__menu', { type: 'button', 'aria-label': 'Menu' }, nIcon('menu')),
        h('span.nt-spacer'),
        h('button.nt-btn', { type: 'button', 'aria-label': 'PDF' }, nIcon('pdf')),
        h('button.nt-btn', { type: 'button', 'aria-label': 'Search' }, nIcon('search')),
        homeMore),
      homeMonth,
      grid),
    fab);

  function paintHome() {
    const notes = allNotes();
    const d = today();
    homeCount.textContent = countLabel(notes.length);
    homeMonth.textContent = d.month;
    grid.replaceChildren(...notes.map((n, i) => h('div.nt-cell',
      h('button.nt-card', { type: 'button', dir: 'auto', on: { click: () => openEditor(i) } }, n.body || n.title),
      h('div.nt-cell__title', { dir: 'auto' }, n.title || 'Text note'),
      h('div.nt-cell__date', d.label))));
  }

  // ───────── editor ─────────
  const title = h('input.nt-title', { type: 'text', placeholder: 'Title', dir: 'auto', autocomplete: 'off', 'aria-label': 'Title' });
  const body = h('textarea.nt-body', { dir: 'auto', autocomplete: 'off', autocapitalize: 'sentences', 'aria-label': 'Note' });
  const edMore = h('button.nt-btn', { type: 'button', 'aria-label': 'More options' }, nIcon('more'));
  onLongPress(edMore, () => close());
  const tool = (name, cls) => h('span.nt-tool', nIcon(name, cls));
  const markTool = tool('checkbox');
  const editor = h('section.nt-editor',
    h('header.nt-bar',
      h('button.nt-btn.nt-bar__back', { type: 'button', 'aria-label': 'Back', on: { click: () => history.back() } }, nIcon('back')),
      title,
      h('button.nt-btn', { type: 'button', 'aria-label': 'Notebook' }, nIcon('book')),
      h('button.nt-btn', { type: 'button', 'aria-label': 'Insert' }, nIcon('plus')),
      edMore),
    h('div.nt-page', h('span.nt-handle', { 'aria-hidden': 'true' }), body),
    h('footer.nt-toolbar',
      tool('penCircle'), markTool, tool('textUnder'), tool('textBox'),
      h('span.nt-tool.nt-tool--text', 'Aa▾'), h('span.nt-tool.nt-tool--text', '15▾'),
      tool('sparkle'), tool('undo', 'nt-ico--undo')));

  body.addEventListener('input', () => {
    let next = body.value;
    if (periodFired(prevBody, next)) {
      // The "." is only the trigger: take it back out so the audience never sees it.
      next = stripTrigger(next);
      body.value = next;
      body.setSelectionRange(next.length, next.length);
      fire(lastWord(next));
    }
    prevBody = next;
  });

  // ───────── print light ─────────
  let trackedId = null;
  const setMark = (m) => { markTool.dataset.mark = m; };
  function paintMark() {
    if (!trackedId) return;
    const list = settings.get('role') === 'remote' ? ctl.remoteJobs : ctl.jobs;
    const job = list.find((j) => j.id === trackedId);
    if (job) setMark(printMark(job.status));
  }
  ctl.addEventListener('change', (e) => { if (e.detail.what === 'jobs' || e.detail.what === 'remote') paintMark(); });
  const resetMark = () => { trackedId = null; setMark('idle'); };

  async function fire(word) {
    if (!word) return;
    const now = Date.now();
    if (word === lastFire.word && now - lastFire.at < 3000) return; // same word, "." typed again right away
    lastFire = { word, at: now };
    log('notes', `"." typed: printing ${JSON.stringify(word)}`);
    try {
      setMark('busy');
      const job = await ctl.send({ kind: 'text', text: word });
      if (!job && settings.get('role') !== 'remote') throw new Error('the print wasn’t queued');
      trackedId = job?.id || null;
      paintMark();
    } catch (e) {
      // Never show anything on screen: the audience is watching. Buzz instead.
      log('notes', `not printed: ${e.message}`, 'warn');
      resetMark();
      buzz('failed');
    }
  }

  function openEditor(i) {
    const note = i >= 0 ? allNotes()[i] : { title: '', body: '' };
    if (!note) return;
    editing = i;
    title.value = note.title;
    body.value = note.body;
    prevBody = body.value;
    home.hidden = true;
    editor.hidden = false;
    history.pushState({ periNotes: 'editor' }, '');
    if (i === -1) { resetMark(); body.focus(); }
  }

  // Save a non-blank note (new ones go first) and show "All notes".
  function closeEditor() {
    if (editing == null) return;
    const note = { title: title.value.trim(), body: body.value.trim() };
    if (note.title || note.body) {
      if (editing === -1) sessionNotes.unshift(note);
      else if (editing < sessionNotes.length) sessionNotes[editing] = note;
      else sessionNotes.unshift(note); // an edited demo note is kept as a session note
    }
    editing = null;
    body.blur(); title.blur();
    editor.hidden = true;
    home.hidden = false;
    paintHome();
  }

  // ───────── shell ─────────
  const root = h('div.nt', { hidden: true, role: 'application', 'aria-label': 'Notes' }, home, editor);
  document.body.append(root);

  const darkMq = window.matchMedia?.('(prefers-color-scheme: dark)');
  function paintTheme() {
    const t = settings.get('notesTheme');
    const dark = t === 'dark' || (t !== 'light' && (darkMq ? darkMq.matches : true));
    root.dataset.theme = dark ? 'dark' : 'light';
    if (isOpen) setThemeColor(dark ? '#000000' : '#fcfcfc');
  }
  function setThemeColor(c) {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) return;
    if (savedThemeColor == null) savedThemeColor = meta.content;
    meta.content = c;
  }
  darkMq?.addEventListener?.('change', paintTheme);
  settings.on(['notesTheme'], paintTheme);
  settings.on(['notesDemo'], () => { if (isOpen && editing == null) paintHome(); });

  // Back button: note → home; on home, stay (re-arm the guard entry).
  function onPop() {
    if (!isOpen) return;
    if (editing != null) closeEditor();
    else history.pushState({ periNotes: 'home' }, '');
  }

  function open() {
    if (isOpen) return;
    isOpen = true;
    editing = null;
    editor.hidden = true;
    home.hidden = false;
    paintTheme();
    paintHome();
    root.hidden = false;
    document.documentElement.dataset.notes = 'true';
    history.pushState({ periNotes: 'home' }, '');
    window.addEventListener('popstate', onPop);
    resetMark();
    // No requestFullscreen(): Chrome then shows a "drag to exit full screen"
    // banner over the new-note button. Install PeriPrint to the home screen
    // to run without the address bar.
    log('notes', 'notes opened');
  }

  function close() {
    if (!isOpen) return;
    if (editing != null) closeEditor();
    isOpen = false;
    root.hidden = true;
    delete document.documentElement.dataset.notes;
    window.removeEventListener('popstate', onPop);
    if (savedThemeColor != null) { document.querySelector('meta[name="theme-color"]').content = savedThemeColor; savedThemeColor = null; }
    buzz('back');
    log('notes', 'notes closed');
    onClose?.();
  }

  editor.hidden = true;
  return { el: root, open, close, get isOpen() { return isOpen; } };
}
