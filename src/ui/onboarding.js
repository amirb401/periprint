// First run: what is this phone? Then connect the printer, or pair with one.
// Also handles opening a pairing link (#relay=…).
import { h, icon, toast } from './dom.js';
import { settings } from './settings.js';
import { openSheet } from './sheet.js';
import { isIOS, bluefyHelp } from './platform.js';

export function runOnboarding(ctl, { done }) {
  const bt = ctl.engine.bluetoothSupported;
  const wrap = h('div.onboard', { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ob-title' });
  document.body.append(wrap);
  const app = document.getElementById('app');
  if (app) app.inert = true;
  const finish = () => { if (app) app.inert = false; wrap.remove(); done(); };

  function roleStep() {
    const card = (role, ico, title, text, suggested) => h('button.role-card', {
      type: 'button', dataset: { suggested: String(!!suggested) },
      on: { click: () => { settings.set('role', role); role === 'printer' ? printerStep() : remoteStep(); } },
    }, icon(ico, 'role-card__ico'),
    h('span.role-card__text', h('span.role-card__title', title), h('span.role-card__desc', text)),
    suggested ? h('span.role-card__tag', 'Suggested for this browser') : null);
    wrap.replaceChildren(h('div.onboard__inner',
      h('div.onboard__mark', { 'aria-hidden': 'true' }, h('span.onboard__slip')),
      h('h1.onboard__title#ob-title', 'What is this phone for?'),
      h('p.onboard__lede', 'You can change this any time in Setup.'),
      h('div.role-cards',
        card('printer', 'printer', 'Printer phone', 'Connects to the printer over Bluetooth and stays near it. You can type predictions on it too.', bt),
        card('remote', 'phone', 'Remote', 'Types predictions and sends them to the printer phone over the internet. Works on iPhone.', !bt)),
      !bt ? (isIOS ? h('div.onboard__note', bluefyHelp({ compact: true })) : h('p.onboard__note', 'This browser can’t use Bluetooth. Use Chrome or Edge to connect the printer, or make this phone a Remote.')) : null,
    ));
  }

  function printerStep() {
    const status = h('p.onboard__status', { 'aria-live': 'polite' });
    const btn = h('button.btn.btn--primary.btn--block', { type: 'button', on: { click: async () => {
      btn.disabled = true;
      status.textContent = 'Pick your printer in the list…';
      try {
        const ok = await ctl.connectPrinter();
        if (ok) { status.textContent = 'Connected.'; setTimeout(finish, 500); return; }
        status.textContent = 'No printer picked. Turn it on and try again.';
      } catch (e) { status.textContent = `Couldn’t connect: ${e.message}`; }
      btn.disabled = false;
    } } }, 'Connect printer');
    wrap.replaceChildren(h('div.onboard__inner',
      h('button.icon-btn.onboard__back', { type: 'button', 'aria-label': 'Back', on: { click: roleStep } }, icon('back')),
      h('h1.onboard__title#ob-title', 'Connect your printer'),
      h('p.onboard__lede', 'Turn the printer on and keep it close. Your phone remembers it, and reconnects by itself from then on.'),
      btn, status,
      h('button.link-btn', { type: 'button', on: { click: finish } }, 'Later'),
    ));
  }

  function remoteStep() {
    const inp = h('input.text-field', { type: 'url', name: 'pairing', placeholder: 'Paste the pairing link', 'aria-label': 'Pairing link', autocomplete: 'off' });
    const status = h('p.onboard__status', { 'aria-live': 'polite' });
    wrap.replaceChildren(h('div.onboard__inner',
      h('button.icon-btn.onboard__back', { type: 'button', 'aria-label': 'Back', on: { click: roleStep } }, icon('back')),
      h('h1.onboard__title#ob-title', 'Pair with the printer phone'),
      h('p.onboard__lede', 'On the printer phone, open Setup › Relay › Create pairing code. Scan the code with this phone’s camera, or paste the link below.'),
      h('div.paste', inp, h('button.btn.btn--primary', { type: 'button', on: { click: () => {
        const p = ctl.parsePairing(inp.value);
        if (!p) { status.textContent = 'That isn’t a pairing link.'; return; }
        settings.patch({ relayRoom: p.room, relaySecret: p.secret });
        finish();
      } } }, 'Pair')),
      status,
      h('button.link-btn', { type: 'button', on: { click: finish } }, 'Later'),
    ));
  }

  roleStep();
}

// Opened via a pairing link: offer to become a Remote paired to that room.
export function handlePairingLink(ctl) {
  if (!/relay=/.test(location.hash)) return false;
  const p = ctl.parsePairing(location.href);
  history.replaceState(null, '', location.pathname + location.search);
  if (!p) { toast('That pairing link isn’t valid', 'err'); return false; }
  if (settings.get('relayRoom') === p.room && settings.get('relaySecret') === p.secret && settings.get('role') === 'remote') return false;
  const sheet = openSheet({
    title: 'Pair as a remote?',
    body: h('div', h('p', 'This phone will send predictions to the printer phone that made this link.'),
      settings.get('role') === 'printer' ? h('p.field__hint', 'It’s currently a printer phone; pairing switches it to Remote.') : null),
    actions: [
      h('button.btn', { type: 'button', on: { click: () => sheet.close() } }, 'Not now'),
      h('button.btn.btn--primary', { type: 'button', on: { click: () => {
        settings.patch({ role: p.role === 'printer' ? 'printer' : 'remote', relayRoom: p.room, relaySecret: p.secret });
        sheet.close();
        toast('Paired', 'ok');
      } } }, 'Pair'),
    ],
  });
  return true;
}
