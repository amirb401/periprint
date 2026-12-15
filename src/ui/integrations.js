// Integrations tab. First one: Go (Goo, 11q.co). Arm before the effect; the
// first NEW value from the configured source is printed as-is, then it disarms.
import { h, icon, toast } from './dom.js';
import { settings } from './settings.js';
import { field, select, section } from './fields.js';
import { log } from './diagnostics.js';
import { buzz } from './haptics.js';
import { GoWatcher, GO_SOURCES, GO_ID_RE, fieldsFor, defaultFieldFor, validField, sourceFor } from '../integrations/go.js';

const goBase = () => (settings.get('relayUrl') || location.origin);

export function createIntegrations(ctl, { onArmedChange } = {}) {
  const watcher = new GoWatcher({ base: goBase() });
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

  const goSect = section('go', 'Go settings', () => (settings.get('goId') ? `ID ${settings.get('goId')}, ${label()}` : 'Not set up'), [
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
    if (!settings.get('goId')) { goSect.open = true; toast('Enter your Goo ID first', 'err'); idIn.focus(); return; }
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
    what.textContent = settings.get('goId') ? `When armed, the next new “${label()}” prints by itself, then it disarms.` : 'Set up your Goo ID below first.';
    onArmedChange?.(watcher.armed);
  };
  watcher.onState = (s) => {
    paint(s);
    if (s.state === 'armed' && s.detail.startsWith('Waiting')) buzz('back');
    if (s.state === 'error') { log('go', s.detail, 'warn'); buzz('lost'); }
    if (s.state === 'arming') log('go', `arming ${settings.get('goSource')}/${settings.get('goField')}`);
  };
  settings.on(['goId', 'goSource', 'goField'], () => {
    if (watcher.armed) { watcher.disarm(); toast('Go settings changed: disarmed'); }
    paint();
  });
  paint();

  const armCard = h('div.card.go-card',
    h('h2.card__title', 'Go'),
    status,
    what,
    armBtn,
    lastOut,
    h('p.field__hint', 'Keep PeriPrint open while armed (it keeps the screen awake). If the phone locks or you switch apps, the watch pauses.'));

  const root = h('main.screen.setup#screen-apps', { 'aria-label': 'Integrations', hidden: true },
    h('header.screen__head', h('h1.screen__title', 'Integrations')),
    h('div.screen__scroll', armCard, goSect));

  return { el: root, watcher, refresh: () => paint() };
}
