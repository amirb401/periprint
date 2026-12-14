// Bottom sheet on top of <dialog>: focus handling, Esc and backdrop tap close.
import { h, icon } from './dom.js';

export function openSheet({ title, body, actions = [], onClose, tall = false, dismissable = true, cls = '' }) {
  const closeBtn = dismissable
    ? h('button.icon-btn.sheet__close', { type: 'button', 'aria-label': 'Close', on: { click: () => close() } }, icon('close'))
    : null;
  const dlg = h(`dialog.sheet${tall ? '.sheet--tall' : ''}${cls ? `.${cls}` : ''}`, { 'aria-label': title || 'Dialog' },
    h('div.sheet__grip', { 'aria-hidden': 'true' }),
    h('header.sheet__head', title ? h('h2.sheet__title', { tabindex: -1, autofocus: true }, title) : null, closeBtn),
    h('div.sheet__body', body),
    actions.length ? h('footer.sheet__actions', actions) : null,
  );
  let closed = false;
  function close(result) {
    if (closed) return;
    closed = true;
    dlg.classList.add('sheet--closing');
    const done = () => { try { dlg.close(); } catch {} dlg.remove(); onClose?.(result); };
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) done(); else setTimeout(done, 180);
  }
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); if (dismissable) close(); });
  dlg.addEventListener('click', (e) => { if (e.target === dlg && dismissable) close(); });
  document.body.append(dlg);
  dlg.showModal();
  return { close, el: dlg };
}
