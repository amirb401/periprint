// Stage: the screen used during the show. Link status, one input, the slip,
// the queue, and one big Send button in the thumb zone.
import { isIOS } from './platform.js';
import { h, icon, toast } from './dom.js';
import { settings } from './settings.js';
import { composeSlip, isEmpty, fontReady, printWidth, modelSpec, usesHandwriting, handwritingGaps, contentLabel } from './compose.js';
import { glyphSet, onGlyphs } from './handwriting.js';
import { preloadFont, fontById, textScripts, fontSupportsHebrew, hebrewFallback } from './fonts.js';
import { textInput, numberPad, cardPicker, drawPad } from './inputs.js';
import { createSlip } from './preview.js';
import { renderQueue, renderRemote } from './queueView.js';

const MODES = [
  { key: 'text', label: 'Text' },
  { key: 'number', label: 'Number' },
  { key: 'draw', label: 'Draw' },
  { key: 'card', label: 'Card' },
];

export function createStage(ctl, { goto }) {
  const engine = ctl.engine;
  const isRemote = () => settings.get('role') === 'remote';

  // ───────── status ─────────
  const lamp = h('span.lamp', { 'aria-hidden': 'true' });
  const headline = h('span.status__head');
  const subline = h('span.status__sub');
  const battFill = h('span.batt__fill');
  const battText = h('span.batt__text');
  const batt = h('span.batt', { hidden: true, title: 'Printer battery' }, h('span.batt__body', battFill), battText);
  const relayLine = h('div.status__relay', { hidden: true });
  const statusBtn = h('button.status__main', { type: 'button', on: { click: onStatusTap } },
    lamp, h('span.status__text', headline, subline));
  const dimBtn = h('button.icon-btn.status__dim', {
    type: 'button', 'aria-label': 'Dim the screen', 'aria-pressed': String(settings.get('dim')),
    on: { click: () => settings.set('dim', !settings.get('dim')) },
  }, icon('moon'));
  const status = h('section.status', { 'aria-live': 'polite' },
    h('div.status__row', statusBtn, batt, dimBtn),
    relayLine);

  async function onStatusTap() {
    if (isRemote()) { if (!settings.get('relayRoom')) goto('setup', 'relay'); else ctl.relayClient?.reconnectNow?.(); return; }
    const st = ctl.printer.state;
    if (!engine.bluetoothSupported) { goto('setup', 'phone'); return; }
    if (st === 'connected' || st === 'connecting') { goto('setup', 'printer'); return; }
    try { await ctl.connectPrinter(); } catch (e) { toast(`Couldn't connect: ${e.message}`, 'err'); }
  }

  function paintStatus() {
    const p = ctl.printer, r = ctl.relay;
    let tone, head, sub;
    if (isRemote()) {
      if (!settings.get('relayRoom')) { tone = 'off'; head = 'Not paired'; sub = 'Tap to pair with the printer phone'; }
      else if (r.state === 'online' && r.peers?.printer) { tone = 'ok'; head = 'Printer phone linked'; sub = 'Ready to send'; }
      else if (r.state === 'online') { tone = 'hold'; head = 'Printer phone offline'; sub = 'Predictions wait until it’s back'; }
      else if (r.state === 'connecting') { tone = 'hold'; head = 'Linking…'; sub = 'Reaching the relay'; }
      else if (r.rejected) { tone = 'err'; head = 'Pairing rejected'; sub = 'Pair again with a fresh link from the printer phone'; }
      else if (r.state === 'unavailable') { tone = 'err'; head = 'Relay unavailable'; sub = 'The relay isn’t reachable from this site'; }
      else { tone = 'err'; head = 'No connection'; sub = 'Retrying automatically'; }
      batt.hidden = true;
    } else {
      if (!engine.bluetoothSupported) { tone = 'err'; head = isIOS ? 'iPhone: open in Bluefy' : 'No Bluetooth here'; sub = isIOS ? 'Tap for how to connect, or make this a Remote' : 'Tap to make this phone a Remote'; }
      else if (p.state === 'connected') { tone = 'ok'; head = 'Printer ready'; sub = p.name || 'Connected'; }
      else if (p.state === 'connecting') { tone = 'hold'; head = 'Connecting…'; sub = p.name || 'Pick your printer in the list'; }
      else if (p.state === 'reconnecting') { tone = 'hold'; head = 'Reconnecting'; sub = p.attempt > 1 ? `Attempt ${p.attempt}. Jobs are held, nothing is lost` : 'Jobs are held, nothing is lost'; }
      else if (p.known) { tone = 'off'; head = 'Printer offline'; sub = 'Tap to reconnect'; }
      else { tone = 'off'; head = 'No printer yet'; sub = 'Tap to connect'; }
      const b = p.battery;
      batt.hidden = b == null || p.state !== 'connected';
      if (b != null) {
        battFill.style.transform = `scaleX(${Math.max(0.04, b / 100)})`;
        battText.textContent = `${b}%`;
        batt.dataset.level = b < 15 ? 'crit' : b < settings.get('batteryMin') ? 'low' : 'ok';
        batt.setAttribute('aria-label', `Printer battery ${b} percent`);
      }
      // Relay sub-line (only when a remote is paired to this printer phone)
      relayLine.hidden = !settings.get('relayRoom');
      if (!relayLine.hidden) {
        const on = r.state === 'online';
        relayLine.dataset.tone = on ? 'ok' : r.state === 'connecting' ? 'hold' : 'off';
        relayLine.replaceChildren(icon('relay'), h('span', on ? `Relay online${r.peers?.sender ? ', remote connected' : ''}` : r.state === 'connecting' ? 'Relay linking…' : r.rejected ? 'Pairing rejected. Make a new code in Setup' : r.state === 'unavailable' ? 'Relay not reachable on this site' : 'Relay offline, retrying'));
      }
    }
    if (isRemote()) relayLine.hidden = true;
    status.dataset.tone = tone;
    headline.textContent = head;
    subline.textContent = sub;
    dimBtn.setAttribute('aria-pressed', String(settings.get('dim')));
    paintSend();
  }

  // ───────── inputs ─────────
  const onChange = () => schedulePreview();
  const inputs = {
    text: textInput({ onChange }),
    number: numberPad({ onChange }),
    card: cardPicker({ onChange }),
    draw: drawPad({
      onChange,
      getWidth: () => (isRemote() ? 384 : printWidth(engine, settings.all()).W),
      getOrientation: () => settings.get('orientation'),
      getBrush: () => settings.get('brush'),
      setBrush: (v) => settings.set('brush', v),
    }),
  };
  const modeBtns = MODES.map((m) => h('button.seg__btn', {
    type: 'button', role: 'tab', dataset: { mode: m.key },
    on: { click: () => setMode(m.key) },
  }, m.label));
  const modeBar = h('nav.seg.modes', { role: 'tablist', 'aria-label': 'Input' }, modeBtns);
  const inputHost = h('div.compose', Object.values(inputs).map((i) => i.el));

  // Handwriting: Mine / Font (only once a glyph set exists)
  const hwBtns = [['mine', 'Mine'], ['font', 'Font']].map(([v, l]) => h('button.seg__btn', {
    type: 'button', dataset: { value: v }, 'aria-pressed': 'false', on: { click: () => settings.set('handwriting', v) },
  }, l));
  const hwGap = h('p.hw-gap', { hidden: true, dir: 'auto' });
  const scriptNote = h('p.script-note', { hidden: true });
  const hwRow = h('div.hw-row', { hidden: true },
    h('span.hw-row__label', 'Handwriting'), h('div.seg.seg--sm', { role: 'group', 'aria-label': 'Handwriting' }, hwBtns));
  function paintHw() {
    const has = !!glyphSet();
    const mode = settings.get('inputMode');
    hwRow.hidden = !has || !(mode === 'text' || mode === 'number' || mode === 'card');
    hwBtns.forEach((b) => { const on = b.dataset.value === settings.get('handwriting'); b.classList.toggle('is-on', on); b.setAttribute('aria-pressed', String(on)); });
    const content = current().content();
    const gaps = !hwRow.hidden && usesHandwriting(content, settings.all()) ? handwritingGaps(contentLabel(content)) : [];
    hwGap.hidden = !gaps.length;
    if (gaps.length) hwGap.textContent = `Not in your handwriting yet: ${gaps.join(' ')}. Those print in the font.`;
    // Hebrew typed but the chosen font has no Hebrew letters: say which face prints them.
    const text = content?.kind === 'text' ? content.text : '';
    const f = fontById(settings.get('font'));
    const needs = textScripts(text).includes('hebrew') && fontSupportsHebrew(f) !== true && !(usesHandwriting(content, settings.all()) && !gaps.length);
    const fb = needs ? hebrewFallback(f) : null;
    scriptNote.hidden = !needs || (fontSupportsHebrew(f) == null && !fb);
    if (!scriptNote.hidden) scriptNote.textContent = fb ? `Hebrew letters use ${fb.label}.` : 'This font has no Hebrew letters; they print in a fallback face.';
  }

  function setMode(key) {
    settings.set('inputMode', key);
    modeBtns.forEach((b) => { const on = b.dataset.mode === key; b.setAttribute('aria-selected', String(on)); b.classList.toggle('is-on', on); });
    for (const [k, i] of Object.entries(inputs)) i.el.hidden = k !== key;
    root.dataset.mode = key;
    paintHw();
    schedulePreview();
  }
  const current = () => inputs[settings.get('inputMode')] || inputs.text;

  // ───────── slip preview ─────────
  const slip = createSlip();
  const mini = createSlip({ compact: true });
  const slipArea = h('section.slip-area', { 'aria-label': 'Print preview' }, slip.el);
  let previewTimer = 0;
  let lastSlip = null;
  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(updatePreview, 150); // sharpie render is ~40 ms desktop, 3–5x on phones
    paintSend();
    paintHw();
  }
  function updatePreview() {
    const content = current().content();
    if (isEmpty(content)) { lastSlip = null; slip.show(null); mini.show(null); paintSend(); return; }
    try {
      const s = settings.all();
      const r = composeSlip(content, isRemote() ? { ...s, model: 'A6' } : s, engine);
      lastSlip = r;
      const opts = { orientation: content.kind === 'image' ? 'upright' : s.orientation, slipLenPx: r?.preview.height, dotsPerMm: modelSpec(engine, isRemote() ? { ...s, model: 'A6' } : s).dpm, note: r && !r.centred ? 'too long to centre on this page' : '' };
      slip.show(r?.preview, opts);
      mini.show(r?.preview, opts);
    } catch (e) {
      console.warn('preview failed', e);
    }
    paintSend();
  }

  // ───────── queue ─────────
  const qList = h('ol.queue__list');
  const qMore = h('button.link-btn', { type: 'button', on: { click: () => { showAll = !showAll; paintQueue(); } } });
  const qClear = h('button.link-btn', { type: 'button', on: { click: () => (isRemote() ? ctl.clearRemoteDone() : ctl.clearDone()) } }, 'Clear finished');
  const qStop = h('button.link-btn.link-btn--warn', { type: 'button', on: { click: async () => {
    const n = await ctl.cancelAll();
    toast(n ? `Cancelled ${n} print${n > 1 ? 's' : ''}` : 'Nothing to cancel');
  } } }, 'Cancel all');
  const qHead = h('header.queue__head', h('h2.queue__title'), h('div.queue__tools', qStop, qClear, qMore));
  const queue = h('section.queue', qHead, qList);
  let showAll = false;
  function paintQueue() {
    const limit = showAll ? 0 : 3;
    let total;
    if (isRemote()) {
      ({ total } = renderRemote(qList, ctl.remoteJobs, { limit }));
      qHead.querySelector('.queue__title').textContent = 'Sent';
      qClear.hidden = !ctl.remoteJobs.some((j) => ['printed', 'failed'].includes(j.status));
      qStop.hidden = true;
    } else {
      const jobs = ctl.jobs;
      ({ total } = renderQueue(qList, jobs, {
        printerUp: ctl.printer.state === 'connected',
        limit,
        onCancel: (id) => ctl.cancel(id),
        onReprint: async (id) => { await ctl.reprint(id); toast('Reprinting'); },
      }));
      qHead.querySelector('.queue__title').textContent = 'Print queue';
      qClear.hidden = !jobs.some((j) => ['done', 'failed', 'cancelled'].includes(j.status));
      qStop.hidden = !jobs.some((j) => ['queued', 'sending', 'paused'].includes(j.status));
    }
    queue.hidden = total === 0;
    qMore.hidden = total <= 3;
    qMore.textContent = showAll ? 'Show less' : `Show all ${total}`;
  }

  // ───────── send ─────────
  const sendLabel = h('span.send__label', 'Send');
  const sendSub = h('span.send__sub');
  const sendBtn = h('button.send', { type: 'button', id: 'sendBtn', on: { click: onSend } },
    h('span.send__text', sendLabel, sendSub), icon('send', 'send__ico'));
  const sendbar = h('div.sendbar', h('div.sendbar__mini', mini.el), sendBtn);
  let busy = false, flashTimer = 0;

  function paintSend() {
    const empty = isEmpty(current().content());
    sendBtn.disabled = busy || empty;
    if (sendBtn.dataset.flash) return;
    if (isRemote()) {
      sendLabel.textContent = 'Send';
      const linked = ctl.relay.state === 'online' && ctl.relay.peers?.printer;
      sendSub.textContent = !settings.get('relayRoom') ? 'Pair first in Setup' : empty ? 'Enter a prediction first' : linked ? 'to the printer phone' : 'held until the printer phone is online';
    } else {
      sendLabel.textContent = 'Send';
      const up = ctl.printer.state === 'connected';
      const active = ctl.jobs.some((j) => ['queued', 'sending', 'paused'].includes(j.status));
      sendSub.textContent = empty ? 'Enter a prediction first' : up ? (active ? 'adds to the queue' : 'prints now') : 'held until the printer connects';
    }
  }

  async function onSend() {
    if (busy) return;
    const content = current().content();
    if (isEmpty(content)) return;
    if (isRemote() && !settings.get('relayRoom')) { toast('Pair with the printer phone first', 'err'); goto('setup', 'relay'); return; }
    busy = true;
    paintSend();
    try {
      await ctl.send(content);
      const held = isRemote() ? !(ctl.relay.state === 'online' && ctl.relay.peers?.printer) : ctl.printer.state !== 'connected';
      flash(held ? 'Held' : 'Sent', held ? (isRemote() ? 'Delivers when the printer phone is back' : 'Prints when the printer connects') : '');
      if (settings.get('clearAfterSend')) current().clear();
      document.activeElement?.blur?.();
    } catch (e) {
      toast(`Not sent: ${e.message}`, 'err');
    } finally {
      setTimeout(() => { busy = false; paintSend(); }, 700); // no accidental double-send
    }
  }

  function flash(label, sub) {
    clearTimeout(flashTimer);
    sendBtn.dataset.flash = 'true';
    sendLabel.textContent = label;
    sendSub.textContent = sub;
    flashTimer = setTimeout(() => { delete sendBtn.dataset.flash; paintSend(); }, 1600);
  }

  // ───────── layout ─────────
  // Main menu: Helper = the input + slip + Send; Solo = quick buttons into the
  // routines (mounted by app.js). The status bar and queue show in both.
  const helperPart = h('div.stage__helper', modeBar, inputHost, hwRow, hwGap, scriptNote, slipArea);
  const soloPart = h('div.stage__solo', { hidden: true });
  const scroll = h('div.stage__scroll', helperPart, soloPart, queue);
  function paintMenu() {
    const solo = settings.get('mainMenu') === 'solo';
    helperPart.hidden = solo;
    soloPart.hidden = !solo;
    document.documentElement.dataset.menu = solo ? 'solo' : 'helper';
  }
  settings.on('mainMenu', paintMenu);
  const root = h('main.screen.stage#screen-stage', { 'aria-label': 'Stage' }, status, scroll);

  ctl.addEventListener('change', (e) => {
    const w = e.detail.what;
    if (w === 'printer' || w === 'relay') { paintStatus(); paintQueue(); }
    if (w === 'jobs' || w === 'remote') { paintQueue(); paintSend(); }
  });
  settings.on(['font'], async () => { preloadFont(settings.get('font')); await fontReady(settings.get('font')); schedulePreview(); });
  settings.on(['handwriting', 'font'], () => { paintHw(); schedulePreview(); });
  onGlyphs(() => { paintHw(); schedulePreview(); });
  settings.on(['orientation', 'model', 'printerType'], () => { inputs.draw.resize(); schedulePreview(); });
  settings.on(['style', 'sizePct', 'strokePct', 'scatter', 'tiltDeg', 'marginMm', 'rowScale', 'textWeight', 'faint', 'faintPct', 'jitter', 'jitterPct', 'dynamicLength', 'pageMm', 'fixedCm', 'padPct', 'feedMm', 'tearGapMm'], schedulePreview);
  settings.on(['role', 'relayRoom', 'batteryMin', 'dim'], () => { paintStatus(); paintQueue(); });

  setMode(settings.get('inputMode'));
  paintMenu();
  paintStatus();
  paintQueue();
  fontReady(settings.get('font')).then(schedulePreview);
  document.fonts?.ready?.then(schedulePreview);

  return { el: root, sendbar, mountSolo: (el) => soloPart.replaceChildren(el), refresh: () => { paintStatus(); paintQueue(); schedulePreview(); } };
}
