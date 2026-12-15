// Pre-show checklist. Live where it can be, a manual tick where it can't.
import { isBluefy } from './platform.js';
import { h, icon, toast } from './dom.js';
import { settings } from './settings.js';
import { buzz } from './haptics.js';
import { log } from './diagnostics.js';

export function createChecklist(ctl, { goto }) {
  const list = h('ul.checks');
  const readyBtn = h('button.btn.btn--primary.btn--block.ready', { type: 'button', on: { click: ready } }, 'Ready');
  const readyNote = h('p.checks__note');
  const isRemote = () => settings.get('role') === 'remote';

  function items() {
    const p = ctl.printer, r = ctl.relay;
    const min = settings.get('batteryMin');
    const awakeOn = settings.get('keepAwake');
    const awake = awakeOn && !!ctl.keepAwakeStatus().wakeLock; // the real lock, not the setting
    const paired = !!settings.get('relayRoom');
    const it = [];
    if (!isRemote()) {
      it.push({
        key: 'printer', label: 'Printer connected', ok: p.state === 'connected',
        detail: p.state === 'connected' ? p.name || '' : p.state === 'reconnecting' ? 'Reconnecting…' : 'Not connected',
        action: p.state === 'connected' ? null : { label: 'Connect', run: () => ctl.connectPrinter().catch((e) => toast(e.message, 'err')) },
      });
      const typeHasBatt = ctl.type.queries;
      if (typeHasBatt) {
        it.push({
          key: 'battery', label: `Battery at least ${min}%`, ok: p.battery != null && p.battery >= min,
          detail: p.battery == null ? 'Unknown until connected' : `${p.battery}%`,
          action: p.state === 'connected' ? { label: 'Check', run: () => ctl.refreshBattery() } : null,
        });
      }
      if (paired) {
        it.push({ key: 'relay', label: 'Relay online', ok: r.state === 'online', detail: r.state === 'online' ? (r.peers?.sender ? 'Remote connected' : 'Waiting for the remote') : 'Offline', action: null });
      }
      it.push({
        key: 'test', label: 'Test print came out', ok: ctl.check.testPrinted,
        detail: ctl.check.testPrinted ? 'This session' : 'Not yet this session',
        action: { label: 'Print test', run: () => ctl.printTest() },
      });
      it.push({ key: 'paper', label: 'Paper loaded and torn once', ok: ctl.check.paper, manual: true, detail: 'So the first slip tears off centred' });
    } else {
      it.push({
        key: 'paired', label: 'Paired with the printer phone', ok: paired,
        detail: paired ? 'Paired' : 'Not paired', action: paired ? null : { label: 'Pair', run: () => goto('setup', 'relay') },
      });
      it.push({
        key: 'peer', label: 'Printer phone online', ok: r.state === 'online' && !!r.peers?.printer,
        detail: r.state !== 'online' ? 'Relay offline' : r.peers?.printer ? 'Online' : 'Not online yet', action: null,
      });
    }
    it.push({
      key: 'awake', label: 'Screen stays awake', ok: awake,
      detail: awake ? 'Screen lock held' : awakeOn ? (isBluefy ? 'Not held in Bluefy. Set Auto-Lock to Never in iPhone Settings › Display & Brightness' : 'Lock not held. Some browsers refuse it; keep the screen on by hand') : 'Off',
      action: awake ? null : awakeOn
        ? { label: 'Retry', run: () => { ctl.setKeepAwake(false); ctl.setKeepAwake(true); } }
        : { label: 'Turn on', run: () => settings.set('keepAwake', true) },
    });
    if (ctl.memoryOnly) {
      it.push({ key: 'store', label: 'Queue survives a reload', ok: false, detail: ctl.memoryReason || 'Storage unavailable: held jobs are lost if the page reloads', action: null });
    }
    return it;
  }

  function paint() {
    const its = items();
    list.replaceChildren(...its.map((i) => {
      const mark = h('span.check__mark', { 'aria-hidden': 'true' }, i.ok ? icon('check') : null);
      const text = h('span.check__text', h('span.check__label', i.label), i.detail ? h('span.check__detail', i.detail) : null);
      let tail = null;
      if (i.manual) {
        const id = `chk-${i.key}`;
        const cb = h('input.check__box', { type: 'checkbox', id, checked: i.ok });
        cb.addEventListener('change', () => { ctl.check.paper = cb.checked; paint(); });
        return h('li.check.check--manual', { dataset: { ok: String(i.ok) } }, h('label.check__tap', { for: id }, cb, mark, text));
      }
      if (i.action) tail = h('button.btn.btn--sm', { type: 'button', on: { click: i.action.run } }, i.action.label);
      return h('li.check', { dataset: { ok: String(i.ok) } }, mark, text, tail);
    }));
    const missing = its.filter((i) => !i.ok);
    readyBtn.textContent = missing.length ? 'Ready anyway' : 'Ready';
    readyBtn.classList.toggle('btn--primary', !missing.length);
    readyNote.textContent = missing.length
      ? `${missing.length} ${missing.length === 1 ? 'item' : 'items'} still open.`
      : 'Everything checks out.';
  }

  function ready() {
    const missing = items().filter((i) => !i.ok).map((i) => i.label);
    ctl.check.readyAt = Date.now();
    log('app', missing.length ? `ready check skipped: ${missing.join(', ')}` : 'ready check passed');
    buzz('printed');
    toast(missing.length ? 'Going on with open items' : 'Ready. Have a great show.', missing.length ? '' : 'ok');
    goto('stage');
  }

  ctl.addEventListener('change', paint);
  settings.on(['keepAwake', 'relayRoom', 'batteryMin', 'role'], paint);
  document.addEventListener('visibilitychange', () => setTimeout(paint, 500));

  const root = h('main.screen.checklist#screen-check', { 'aria-label': 'Pre-show check', hidden: true },
    h('header.screen__head', h('h1.screen__title', 'Pre-show check'), h('p.screen__lede', 'Run through this before you walk on.')),
    h('div.screen__scroll', list, readyNote),
    h('div.screen__foot', readyBtn));
  paint();
  return { el: root, refresh: paint };
}
