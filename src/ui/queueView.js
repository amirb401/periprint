// Print queue rows (printer phone) and sent-items rows (remote).
import { h, icon, clear } from './dom.js';
import { fmtTime } from './diagnostics.js';
import { normProgress } from './controller.js';

const FINAL = new Set(['done', 'failed', 'cancelled']);

// The slip preview made when the job was queued (meta.thumb), if any.
function setThumb(img, src) {
  img.hidden = !src;
  if (src && img.getAttribute('src') !== src) img.src = src;
}

function describe(job, printerUp) {
  const pct = Math.round(normProgress(job.progress) * 100);
  switch (job.status) {
    case 'queued':
      return printerUp
        ? { word: 'Up next', sub: 'Starting in a moment', tone: 'wait' }
        : { word: 'Holding', sub: 'Prints as soon as the printer connects', tone: 'hold' };
    case 'sending': return job.reprinted
      ? { word: `Reprinting ${pct}%`, sub: 'Printer restarted. Tear off and discard the partial slip; this is a fresh one.', tone: 'live', pct }
      : { word: `Printing ${pct}%`, sub: '', tone: 'live', pct };
    case 'paused': return { word: 'Holding', sub: `Link dropped at ${pct}%. Resumes automatically.`, tone: 'hold', pct };
    case 'done': return { word: 'Printed', sub: `${job.reprinted ? 'Fresh slip after a printer restart · ' : ''}${fmtTime(job.finishedAt || job.updatedAt || job.createdAt)}`, tone: 'ok' };
    case 'failed': return { word: "Didn't print", sub: job.error || 'Tap Reprint to try again', tone: 'err' };
    case 'cancelled': return { word: 'Cancelled', sub: '', tone: 'mute' };
    default: return { word: job.status, sub: '', tone: 'mute' };
  }
}

export function renderQueue(listEl, jobs, { printerUp, onCancel, onReprint, limit = 0 }) {
  const rows = jobs.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const shown = limit ? rows.slice(0, limit) : rows;
  // Reuse rows by id so progress updates don't rebuild the DOM (no flicker).
  const existing = new Map(Array.from(listEl.children).map((el) => [el.dataset.id, el]));
  const frag = [];
  for (const job of shown) {
    const d = describe(job, printerUp);
    let row = existing.get(job.id);
    if (!row) {
      row = h('li.job', { dataset: { id: job.id } },
        h('div.job__main',
          h('div.job__label', { dir: 'auto' }),
          h('img.job__thumb', { alt: '', hidden: true }),
          h('div.job__state', h('span.job__dot', { 'aria-hidden': 'true' }), h('span.job__word'), h('span.job__sub'))),
        h('div.job__actions'),
        h('div.job__bar', { 'aria-hidden': 'true' }, h('span')),
      );
    }
    existing.delete(job.id);
    row.dataset.tone = d.tone;
    row.dataset.status = job.status;
    row.querySelector('.job__label').textContent = job.label || 'Untitled';
    setThumb(row.querySelector('.job__thumb'), job.meta?.thumb);
    row.querySelector('.job__word').textContent = d.word;
    row.querySelector('.job__sub').textContent = d.sub;
    const bar = row.querySelector('.job__bar span');
    bar.style.transform = `scaleX(${d.pct != null ? d.pct / 100 : job.status === 'done' ? 1 : 0})`;
    const actions = row.querySelector('.job__actions');
    const want = FINAL.has(job.status) ? 'reprint' : 'cancel';
    if (actions.dataset.kind !== want) {
      clear(actions);
      actions.dataset.kind = want;
      if (want === 'reprint') {
        actions.append(h('button.btn.btn--quiet.btn--sm', { type: 'button', on: { click: () => onReprint(job.id) } }, icon('reprint'), h('span', 'Reprint')));
      } else {
        actions.append(h('button.btn.btn--quiet.btn--sm', { type: 'button', on: { click: () => onCancel(job.id) } }, h('span', 'Cancel')));
      }
    }
    frag.push(row);
  }
  for (const el of existing.values()) el.remove();
  frag.forEach((row, i) => { if (listEl.children[i] !== row) listEl.insertBefore(row, listEl.children[i] || null); });
  return { total: rows.length, shown: shown.length };
}

const REMOTE_WORDS = {
  pending: { word: 'Sending', sub: 'On its way to the relay', tone: 'wait' },
  queued: { word: 'Waiting', sub: 'Delivered when the printer phone is online', tone: 'hold' },
  received: { word: 'Received', sub: 'The printer phone has it', tone: 'live' },
  printing: { word: 'Printing', sub: '', tone: 'live' },
  printed: { word: 'Printed', sub: '', tone: 'ok' },
  failed: { word: "Didn't print", sub: 'Check the printer phone', tone: 'err' },
};

export function renderRemote(listEl, items, { limit = 0 } = {}) {
  clear(listEl);
  const rows = items.slice().sort((a, b) => b.at - a.at);
  for (const it of limit ? rows.slice(0, limit) : rows) {
    const d = REMOTE_WORDS[it.status] || { word: it.status, sub: '', tone: 'mute' };
    listEl.append(h('li.job', { dataset: { id: it.id, tone: d.tone, status: it.status } },
      h('div.job__main',
        h('div.job__label', { dir: 'auto' }, it.label || 'Prediction'),
        it.thumb ? h('img.job__thumb', { alt: '', src: it.thumb }) : null,
        h('div.job__state', h('span.job__dot', { 'aria-hidden': 'true' }), h('span.job__word', d.word), h('span.job__sub', d.sub || fmtTime(it.at)))),
    ));
  }
  return { total: rows.length };
}
