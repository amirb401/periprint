// Tear-gap calibration wizard: print a ruler, read the number at the torn
// edge, save it as tearGapMm, then feed the leftover ruler out.
import { h, toast } from './dom.js';
import { settings } from './settings.js';
import { openSheet } from './sheet.js';

export function openCalibration(ctl) {
  let step = 1;
  let jobId = null;
  let value = Math.round(settings.get('tearGapMm'));
  const body = h('div.wizard');
  const steps = h('ol.wizard__steps', { 'aria-label': 'Steps' },
    ['Print', 'Read', 'Clear'].map((l, i) => h('li', { dataset: { n: i + 1 } }, l)));

  const onChange = () => { if (step === 1) paint(); };
  ctl.addEventListener('change', onChange);

  function jobState() {
    if (!jobId) return null;
    return ctl.jobs.find((j) => j.id === jobId)?.status || null;
  }

  function paint() {
    steps.querySelectorAll('li').forEach((li) => {
      const n = Number(li.dataset.n);
      li.dataset.state = n < step ? 'done' : n === step ? 'now' : 'next';
    });
    let content;
    if (step === 1) {
      const st = jobState();
      const up = ctl.printer.state === 'connected';
      content = [
        h('h3.wizard__title', 'Print the calibration slip'),
        h('p', 'Tap Print, wait for the printer to stop, then tear the slip off against the serrated edge, exactly as you would during the show.'),
        !up && !st ? h('p.field__hint.field__hint--warn', 'The printer isn’t connected. The slip will print as soon as it is.') : null,
        st ? h('p.wizard__status', { dataset: { tone: st === 'done' ? 'ok' : st === 'failed' ? 'err' : 'hold' } },
          st === 'done' ? 'Printed. Tear it off, then continue.' : st === 'failed' ? 'That didn’t print. Try again.' : st === 'paused' ? 'Holding, resumes when the printer is back…' : 'Printing…') : null,
        h('div.btn-row',
          h('button.btn', { type: 'button', on: { click: async () => { const j = await ctl.printCalibration(); jobId = j?.id; paint(); } } }, st ? 'Print again' : 'Print calibration slip'),
          h('button.btn.btn--primary', { type: 'button', disabled: st !== 'done', on: { click: () => { step = 2; paint(); } } }, 'I’ve torn it off')),
        h('button.link-btn', { type: 'button', on: { click: () => { step = 2; paint(); } } }, 'I already have a slip'),
      ];
    } else if (step === 2) {
      const out = h('output.stepper__val', { 'aria-live': 'polite' }, String(value));
      const set = (v) => { value = Math.max(0, Math.min(40, v)); out.textContent = String(value); };
      content = [
        h('h3.wizard__title', 'What number is at the torn edge?'),
        h('p', 'Look at the torn bottom edge of the slip. Find the lowest number whose underline is still fully on the slip (ignore numbers cut in half). Enter that number.'),
        h('div.stepper',
          h('button.stepper__btn', { type: 'button', 'aria-label': 'Less', on: { click: () => set(value - 1) } }, '−'),
          h('div.stepper__mid', out, h('span.stepper__unit', 'mm')),
          h('button.stepper__btn', { type: 'button', 'aria-label': 'More', on: { click: () => set(value + 1) } }, '+')),
        h('p.field__hint', 'If you can see the 0 line, enter 0: the printer fed extra paper by itself.'),
        h('div.btn-row',
          h('button.btn', { type: 'button', on: { click: () => { step = 1; paint(); } } }, 'Back'),
          h('button.btn.btn--primary', { type: 'button', on: { click: () => {
            settings.patch({ tearGapMm: value, tearGapCalibrated: true });
            toast(`Tear gap saved: ${value} mm`, 'ok');
            step = 3; paint();
          } } }, 'Save')),
      ];
    } else {
      content = [
        h('h3.wizard__title', 'Clear the leftover ruler'),
        h('p', `The rest of the ruler is still inside the printer. Tap Feed & tear, then tear it away. From now on every slip tears off centred.`),
        h('div.btn-row',
          h('button.btn', { type: 'button', on: { click: async () => { await ctl.feedClear(); toast('Feeding paper'); } } }, 'Feed & tear'),
          h('button.btn.btn--primary', { type: 'button', on: { click: () => sheet.close() } }, 'Done')),
      ];
    }
    body.replaceChildren(steps, h('div.wizard__body', content));
  }

  paint();
  const sheet = openSheet({ title: 'Tear-gap calibration', body, tall: true, onClose: () => ctl.removeEventListener('change', onChange) });
  return sheet;
}

// Print-proportions calibration: print four pre-squashed circles at 1 row per
// px, ask which looks round, save that candidate's rows-per-px as rowScale.
export function openProportionCalibration(ctl) {
  let step = 1;
  let jobId = null;
  let options = ctl.proportionOptions();
  const body = h('div.wizard');
  const steps = h('ol.wizard__steps', { 'aria-label': 'Steps' },
    ['Print', 'Pick'].map((l, i) => h('li', { dataset: { n: i + 1 } }, l)));
  const onChange = () => { if (step === 1) paint(); };
  ctl.addEventListener('change', onChange);
  const jobState = () => (jobId ? ctl.jobs.find((j) => j.id === jobId)?.status || null : null);

  function paint() {
    steps.querySelectorAll('li').forEach((li) => {
      const n = Number(li.dataset.n);
      li.dataset.state = n < step ? 'done' : n === step ? 'now' : 'next';
    });
    let content;
    if (step === 1) {
      const st = jobState();
      content = [
        h('h3.wizard__title', 'Print the proportion test'),
        h('p', 'It prints four circles, each squashed a different amount. On your printer exactly one of them comes out round.'),
        ctl.printer.state !== 'connected' && !st ? h('p.field__hint.field__hint--warn', 'The printer isn’t connected. The test prints as soon as it is.') : null,
        st ? h('p.wizard__status', { dataset: { tone: st === 'done' ? 'ok' : st === 'failed' ? 'err' : 'hold' } },
          st === 'done' ? 'Printed. Tear it off and have a look.' : st === 'failed' ? 'That didn’t print. Try again.' : st === 'paused' ? 'Holding, resumes when the printer is back…' : 'Printing…') : null,
        h('div.btn-row',
          h('button.btn', { type: 'button', on: { click: async () => { const j = await ctl.printProportionTest(); jobId = j?.id; if (j?.options) options = j.options; paint(); } } }, st ? 'Print again' : 'Print test'),
          h('button.btn.btn--primary', { type: 'button', disabled: st !== 'done', on: { click: () => { step = 2; paint(); } } }, 'Next')),
        h('button.link-btn', { type: 'button', on: { click: () => { step = 2; paint(); } } }, 'I already have the test slip'),
      ];
    } else {
      const cur = Number(settings.get('rowScale')) || null;
      content = [
        h('h3.wizard__title', 'Which letter’s circle looks round?'),
        h('p', 'Hold the slip flat. Pick the letter next to the circle that is neither tall nor wide.'),
        h('div.pick-grid', options.map((o) => h('button.pick', {
          type: 'button', 'aria-pressed': String(cur != null && Math.abs(cur - o.rowScale) < 1e-3),
          on: { click: () => {
            settings.set('rowScale', o.rowScale);
            toast(`Proportions saved: ${o.label}`, 'ok');
            sheet.close();
          } },
        }, h('span.pick__letter', o.label)))),
        h('div.btn-row',
          h('button.btn', { type: 'button', on: { click: () => { step = 1; paint(); } } }, 'Back'),
          h('button.btn.btn--quiet', { type: 'button', on: { click: () => { settings.set('rowScale', null); toast('Using the printer’s default proportions'); sheet.close(); } } }, 'Use model default')),
      ];
    }
    body.replaceChildren(steps, h('div.wizard__body', content));
  }

  paint();
  const sheet = openSheet({ title: 'Print proportions', body, tall: true, onClose: () => ctl.removeEventListener('change', onChange) });
  return sheet;
}
