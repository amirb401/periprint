// Settings-bound form controls. Each control writes straight to `settings` and
// follows external changes (e.g. auto-detected printer type).
import { h } from './dom.js';
import { settings } from './settings.js';

let uid = 0;
const nextId = (k) => `f-${k}-${++uid}`;

export function field(label, control, hint, { id } = {}) {
  const ctl = control.matches?.('input,select,textarea') ? control : control.querySelector?.('input,select,textarea');
  if (ctl && !ctl.id) ctl.id = nextId('field');
  if (ctl && !ctl.name) ctl.name = ctl.id;
  const cid = id || ctl?.id || null;
  return h('div.field',
    label ? (cid ? h('label.field__label', { for: cid }, label) : h('span.field__label', label)) : null,
    control,
    hint ? h('p.field__hint', hint) : null);
}

export function seg(key, options, { label, onSet } = {}) {
  const btns = options.map((o) => h('button.seg__btn', {
    type: 'button', role: 'radio', dataset: { value: String(o.value) },
    on: { click: () => { settings.set(key, o.value); onSet?.(o.value); } },
  }, o.label));
  const el = h('div.seg', { role: 'radiogroup', 'aria-label': label || key }, btns);
  const sync = () => btns.forEach((b, i) => {
    const on = settings.get(key) === options[i].value;
    b.setAttribute('aria-checked', String(on));
    b.classList.toggle('is-on', on);
  });
  settings.on(key, sync);
  sync();
  return el;
}

export function toggle(key, label, hint, { onSet } = {}) {
  const id = nextId(key);
  const input = h('input.switch__input', { type: 'checkbox', id, role: 'switch' });
  input.checked = !!settings.get(key);
  input.addEventListener('change', () => { settings.set(key, input.checked); onSet?.(input.checked); });
  settings.on(key, (k, v) => { input.checked = !!v; });
  return h('div.field.field--switch',
    h('label.switch', { for: id },
      h('span.switch__text', h('span.switch__label', label), hint ? h('span.field__hint', hint) : null),
      input,
      h('span.switch__track', { 'aria-hidden': 'true' }, h('span.switch__thumb'))));
}

export function range(key, { min, max, step = 1, fmt = (v) => String(v), disabledWhen } = {}) {
  const id = nextId(key);
  const out = h('output.range__val', { for: id });
  const input = h('input.range', { type: 'range', id, min, max, step });
  input.value = settings.get(key);
  const paint = () => {
    out.textContent = fmt(Number(input.value));
    input.style.setProperty('--fill', `${((input.value - min) / (max - min)) * 100}%`);
    if (disabledWhen) input.disabled = disabledWhen();
  };
  input.addEventListener('input', () => { settings.set(key, Number(input.value)); paint(); });
  settings.on(key, (k, v) => { if (Number(input.value) !== v) input.value = v; paint(); });
  if (disabledWhen) settings.subscribe(() => paint());
  paint();
  return h('div.range-wrap', input, out);
}

export function number(key, { min, max, step = 1, unit = '', parse = Number, onSet } = {}) {
  const id = nextId(key);
  const input = h('input.num-in', { type: 'number', id, min, max, step, inputmode: 'decimal' });
  input.value = settings.get(key);
  input.addEventListener('change', () => {
    let v = parse(input.value);
    if (!Number.isFinite(v)) { input.value = settings.get(key); return; }
    v = Math.min(max, Math.max(min, v));
    input.value = v;
    settings.set(key, v);
    onSet?.(v);
  });
  settings.on(key, (k, v) => { if (parse(input.value) !== v) input.value = v; });
  return h('div.num-wrap', input, unit ? h('span.num-unit', unit) : null);
}

export function select(key, options, { parse = (v) => v, onSet } = {}) {
  const id = nextId(key);
  const sel = h('select.select', { id });
  const fill = (opts) => {
    sel.replaceChildren(...opts.map((o) => h('option', { value: String(o.value) }, o.label)));
    sel.value = String(settings.get(key));
  };
  fill(typeof options === 'function' ? options() : options);
  sel.addEventListener('change', () => { settings.set(key, parse(sel.value)); onSet?.(parse(sel.value)); });
  settings.on(key, (k, v) => { sel.value = String(v); });
  return Object.assign(sel, { refill: (opts) => fill(opts) });
}

export function section(id, title, summaryFn, children, { open = false } = {}) {
  const summary = h('span.sect__summary');
  const det = h('details.sect', { id: `sect-${id}`, open },
    h('summary.sect__head', h('span.sect__title', title), summary, h('span.sect__chev', { 'aria-hidden': 'true' })),
    h('div.sect__body', children));
  const paint = () => { summary.textContent = summaryFn ? summaryFn() : ''; };
  settings.subscribe(paint);
  paint();
  return Object.assign(det, { repaint: paint });
}
