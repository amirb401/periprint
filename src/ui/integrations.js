// Routines tab. Self-working routines first, then integrations; each one is a
// collapsible block.
// Notes: a fake notes app for performing solo; "." after a word prints it.
// Pocket Writing: write blind on a black screen, one letter at a time.
// Goo (11q.co): arm before the effect; the first NEW value from the configured
// source is printed as-is, then it disarms.
import { h, icon, toast } from './dom.js';
import { settings } from './settings.js';
import { field, select, section, seg } from './fields.js';
import { createNotes } from './notes.js';
import { createPocket } from './pocket.js';
import { log } from './diagnostics.js';
import { buzz } from './haptics.js';
import { GoWatcher, GO_SOURCES, GO_ID_RE, fieldsFor, defaultFieldFor, validField, sourceFor } from '../integrations/go.js';

const goBase = () => (settings.get('relayUrl') || location.origin);

export function createIntegrations(ctl, { goto, onArmedChange } = {}) {
  const watcher = new GoWatcher({ base: goBase() });
  let paintQuickGoo = null; // set once the Solo buttons exist
  settings.on('relayUrl', () => { watcher.base = goBase(); });

  // ───────── settings ─────────
  const idIn = h('input.text-field', { type: 'text', name: 'goId', inputmode: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: 'e.g. 12', 'aria-label': 'Goo ID' });
  idIn.value = settings.get('goId');
  idIn.addEventListener('change', () => { settings.set('goId', idIn.value.trim()); });
  settings.on('goId', (k, v) => { if (idIn.value.trim() !== v) idIn.value = v; });

  const srcOpts = Object.entries(GO_SOURCES).map(([k, s]) => ({ value: k, label: `${s.label}${s.pro ? '  · PRO' : ''}` }));
  const srcSel = select('goSource', srcOpts, { onSet: (v) => { if (!validField(v, settings.get('goField'))) settings.set('goField', defaultFieldFor(v)); } });
  const fieldOpts = () => fieldsFor(settings.get('goSource')).map((f) => ({ value: f.key, label: f.label }));
  if (!validField(settings.get('goSource'), settings.get('goField'))) settings.set('goField', defaultFieldFor(settings.get('goSource')));
  const fieldSel = select('goField', fieldOpts);
  settings.on('goSource', () => fieldSel.refill(fieldOpts()));

  const testOut = h('p.field__hint', { 'aria-live': 'polite' });
  const testBtn = h('button.btn.btn--sm', { type: 'button', on: { click: async () => {
    const gooId = settings.get('goId');
    if (!GO_ID_RE.test(gooId)) { testOut.textContent = 'Enter your Goo ID first.'; return; }
    testBtn.disabled = true;
    testOut.textContent = 'Asking Go…';
    const r = await watcher.fetchOnce(settings.get('goSource'), gooId, settings.get('goField'));
    testBtn.disabled = false;
    testOut.classList.toggle('field__hint--warn', !!r.error);
    testOut.textContent = r.error ? r.error : r.value ? `Right now it would print: “${r.value}”` : 'Connected. Nothing there yet.';
  } } }, 'Test connection');

  const label = () => {
    const s = sourceFor(settings.get('goSource'));
    const f = s.fields.find((x) => x.key === settings.get('goField')) || s.fields[0];
    return `${s.label} › ${f.label}`;
  };

  const goSect = section('go', 'Goo settings', () => (settings.get('goId') ? `ID ${settings.get('goId')}, ${label()}` : 'Not set up'), [
    field('Goo ID', idIn, 'The ID of your Goo page (the number or name in your Goo link).'),
    field('What to watch', srcSel, 'PRO sources need a Goo PRO account.'),
    field('What to print', fieldSel, 'Printed exactly as Go returns it, in your chosen font or handwriting.'),
    h('div.btn-row', testBtn),
    testOut,
  ], { open: !settings.get('goId') });

  // ───────── arm card ─────────
  const lampText = h('strong');
  const lampSub = h('span');
  const status = h('div.pstatus', { dataset: { tone: 'off' } }, h('span.lamp', { 'aria-hidden': 'true' }), h('span.pstatus__text', lampText, lampSub));
  const what = h('p.field__hint');
  const armBtn = h('button.btn.btn--primary.btn--block.go-arm', { type: 'button', on: { click: () => (watcher.armed ? watcher.disarm() : arm()) } });
  const lastOut = h('p.go-last', { hidden: true });

  async function arm() {
    if (!settings.get('goId')) {
      goto?.('apps');
      gooBlock.open = true; goSect.open = true;
      toast('Enter your Goo ID first', 'err');
      idIn.focus();
      return;
    }
    if (settings.get('role') !== 'remote' && !ctl.engine.transport?.connected) toast('Printer not connected: it will print when it reconnects');
    await watcher.arm({ gooId: settings.get('goId'), source: settings.get('goSource'), field: settings.get('goField') });
  }

  watcher.onFire = async (text, { source, field: f }) => {
    log('go', `new ${source}/${f}: printing ${text.length} chars`);
    lastOut.hidden = false;
    lastOut.textContent = `Printed: “${text}”`;
    const job = await ctl.send({ kind: 'text', text });
    if (!job && settings.get('role') !== 'remote') throw new Error('the print wasn’t queued');
  };

  const paint = ({ state, detail } = { state: watcher.state, detail: watcher.detail }) => {
    const tone = state === 'armed' ? 'ok' : state === 'arming' ? 'hold' : 'off';
    status.dataset.tone = tone;
    lampText.textContent = ({ idle: 'Not armed', arming: 'Arming…', armed: 'Armed', fired: 'Printed', error: 'Not armed' })[state] || state;
    lampSub.textContent = state === 'fired' ? '' : detail ? `, ${detail}` : '';
    status.classList.toggle('pstatus--err', state === 'error');
    armBtn.replaceChildren(h('span', watcher.armed ? 'Disarm' : 'Arm'));
    armBtn.classList.toggle('btn--primary', !watcher.armed);
    paintQuickGoo?.();
    what.textContent = settings.get('goId') ? `When armed, the next new “${label()}” prints by itself, then it disarms.` : 'Set up your Goo ID below first.';
    onArmedChange?.(watcher.armed);
  };
  watcher.onState = (s) => {
    paint(s);
    gooBlock.repaint(); // defined below; onState only fires after arming
    if (s.state === 'armed' && s.detail.startsWith('Waiting')) buzz('back');
    if (s.state === 'error') { log('go', s.detail, 'warn'); buzz('lost'); }
    if (s.state === 'arming') log('go', `arming ${settings.get('goSource')}/${settings.get('goField')}`);
  };
  settings.on(['goId', 'goSource', 'goField'], () => {
    if (watcher.armed) { watcher.disarm(); toast('Go settings changed: disarmed'); }
    paint();
  });
  paint();

  // ───────── Notes (self-working routine) ─────────
  const notes = createNotes(ctl);
  const openNotes = () => {
    if (settings.get('role') !== 'remote' && !ctl.engine.transport?.connected) toast('Printer not connected: words will print when it reconnects');
    notes.open();
  };
  const demoIn = h('textarea.text-field.notes-demo', { rows: 4, dir: 'auto', spellcheck: 'false', 'aria-label': 'Notes on the home screen' });
  demoIn.value = settings.get('notesDemo');
  demoIn.addEventListener('change', () => settings.set('notesDemo', demoIn.value));
  settings.on('notesDemo', (k, v) => { if (demoIn.value !== v) demoIn.value = v; });
  const notesSect = section('notes', 'Notes settings', () => (settings.get('notesTheme') === 'auto' ? 'Theme follows the phone' : `${settings.get('notesTheme') === 'dark' ? 'Dark' : 'Light'} theme`), [
    field('Theme', seg('notesTheme', [{ value: 'auto', label: 'Phone' }, { value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }], { label: 'Notes theme' }), 'Match what your real Notes app looks like.'),
    field('Notes on the home screen', demoIn, 'One per line, as “Title: text” or just text. Notes you write during the show are kept until the page reloads.'),
  ]);
  const notesBlock = block('notes', 'Notes', () => 'Samsung Notes look-alike', [
    h('p.field__hint', 'Perform without an assistant. Opens a notes app that looks like Samsung Notes. Write words one per line, as many as you like. When you type “.” right after a word, that word prints. The “.” is only the trigger: it disappears as soon as you type it. The checkbox icon in the bottom bar shows a dot while printing and a tick when done.'),
    h('button.btn.btn--primary.btn--block', { type: 'button', on: { click: openNotes } }, h('span', 'Open Notes')),
    h('p.field__hint', 'To get back here, long-press ⋮ (top right). The phone’s Back button only goes from a note back to “All notes”, never out of Notes.'),
    notesSect,
  ]);

  // ───────── Pocket Writing (self-working routine) ─────────
  const pocket = createPocket(ctl);
  const openPocket = () => {
    if (settings.get('role') !== 'remote' && !ctl.engine.transport?.connected) toast('Printer not connected: it will print when it reconnects');
    pocket.open();
  };
  const dirLabel = () => (settings.get('pocketDir') === 'rtl' ? 'Right to left' : 'Left to right');
  const pocketBlock = block('pocket', 'Pocket Writing', dirLabel, [
    h('p.field__hint', 'Write a word blind, with the phone in your pocket. Opens a black screen. Write one letter at a time, anywhere on the screen; each letter is cropped and set beside the previous one, so the slip reads as one word in your handwriting.'),
    field('Direction', seg('pocketDir', [{ value: 'ltr', label: 'Left to right' }, { value: 'rtl', label: 'Right to left' }], { label: 'Writing direction' }), 'Right to left for Hebrew: the first letter you write goes on the right.'),
    field('Letter size', seg('pocketSize', [{ value: 'even', label: 'Even' }, { value: 'written', label: 'As written' }], { label: 'Letter size' }), 'Even: tidies the sizes (best when writing blind) but keeps short letters short (י next to ו) and tall ones tall (ל, ק). As written: keeps every letter’s size as you wrote it. Print size follows Look → Size, pen width follows the Draw brush.'),
    h('button.btn.btn--primary.btn--block', { type: 'button', on: { click: openPocket } }, h('span', 'Open Pocket Writing')),
    h('ul.field__hint.pk-help',
      h('li', h('strong', 'Hold one finger still 2 s'), ' to start (long buzz, then a short one).'),
      h('li', h('strong', 'Write'), ' one letter at a time. For a letter with more than one stroke (ה, ק, t, x, i), start the next stroke within half a second. The tiny tick means the letter is done.'),
      h('li', h('strong', 'Tap'), ' after the tick for a space between words; ', h('strong', 'two-finger tap'), ' removes the last letter.'),
      h('li', h('strong', 'Hold one finger still 2 s'), ' again to stop and print.'),
      h('li', h('strong', 'Hold two fingers 2 s'), ' to come back here. Back never leaves the black screen.')),
  ]);

  // ───────── Goo (integration) ─────────
  const gooBlock = block('goo', 'Goo', () => `${lampText.textContent}${settings.get('goId') ? '' : ', not set up'}`, [
    status,
    what,
    armBtn,
    lastOut,
    h('p.field__hint', 'Keep PeriPrint open while armed (it keeps the screen awake). If the phone locks or you switch apps, the watch pauses.'),
    goSect,
  ]);

  // ───────── Solo main menu: one big button per routine ─────────
  const quickBtn = (title, sub, onClick, extra = null) => h('button.quick__btn', { type: 'button', on: { click: onClick } },
    extra, h('span.quick__text', h('span.quick__title', title), sub));
  const pocketSub = h('span.quick__sub');
  const gooSub = h('span.quick__sub');
  const gooLamp = h('span.lamp', { 'aria-hidden': 'true' });
  const quickGoo = quickBtn('Goo', gooSub, () => (watcher.armed ? watcher.disarm() : arm()), gooLamp);
  paintQuickGoo = () => {
    const st = watcher.state;
    quickGoo.dataset.tone = st === 'armed' ? 'ok' : st === 'arming' ? 'hold' : 'off';
    gooSub.textContent = !settings.get('goId') ? 'Not set up: tap to enter your Goo ID'
      : watcher.armed ? `${lampText.textContent}${lampSub.textContent} · Tap to disarm`
        : !lastOut.hidden ? `${lastOut.textContent} · Tap to arm again`
          : st === 'error' ? `${watcher.detail || 'Error'} · Tap to arm`
            : `Tap to arm: prints the next new ${label()}`;
  };
  const paintPocketSub = () => { pocketSub.textContent = `Black screen, ${dirLabel().toLowerCase()}`; };
  settings.on(['pocketDir'], paintPocketSub);
  paintPocketSub();
  const quick = h('section.quick', { 'aria-label': 'Routines' },
    quickBtn('Notes', h('span.quick__sub', 'Samsung Notes look-alike'), openNotes),
    quickBtn('Pocket Writing', pocketSub, openPocket),
    quickGoo);
  paintQuickGoo();

  const root = h('main.screen.setup#screen-apps', { 'aria-label': 'Routines', hidden: true },
    h('header.screen__head', h('h1.screen__title', 'Routines')),
    h('div.screen__scroll',
      h('h2.group-title', 'Self-working'),
      notesBlock,
      pocketBlock,
      h('h2.group-title', 'Integrations'),
      gooBlock));

  return { el: root, quick, watcher, notes, pocket, refresh: () => { paint(); gooBlock.repaint(); } };
}

// A routine or integration: a card whose title row collapses it. The open/closed
// state is remembered on this phone.
const BLOCKS_KEY = 'periprint.blocks';
function blockState() { try { return JSON.parse(localStorage.getItem(BLOCKS_KEY) || '{}') || {}; } catch { return {}; } }
function block(id, title, summaryFn, children) {
  const saved = blockState()[id];
  const summary = h('span.block__summary');
  const det = h('details.block', { id: `block-${id}`, open: saved == null ? true : !!saved },
    h('summary.block__head', h('span.block__title', title), summary, h('span.sect__chev', { 'aria-hidden': 'true' })),
    h('div.block__body', children));
  det.addEventListener('toggle', () => {
    try { localStorage.setItem(BLOCKS_KEY, JSON.stringify({ ...blockState(), [id]: det.open })); } catch { /* private mode */ }
  });
  const paint = () => { summary.textContent = summaryFn ? summaryFn() : ''; };
  settings.subscribe(paint);
  paint();
  return Object.assign(det, { repaint: paint });
}
