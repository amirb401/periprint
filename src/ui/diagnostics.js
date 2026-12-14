// Diagnostics log: timestamped connection / relay / job events, persisted so
// the performer can read (and copy) what happened after a show.

const KEY = 'periprint.diag.v1';
const MAX = 400;
let entries = [];
try { entries = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { entries = []; }
const listeners = new Set();
let saveTimer = 0;

function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { localStorage.setItem(KEY, JSON.stringify(entries)); } catch { /* ignore */ }
  }, 400);
}

// area: 'printer' | 'relay' | 'job' | 'app'; level: 'info' | 'warn' | 'error'
export function log(area, msg, level = 'info') {
  const e = { t: Date.now(), area, level, msg: String(msg) };
  entries.push(e);
  if (entries.length > MAX) entries.splice(0, entries.length - MAX);
  save();
  for (const fn of listeners) fn(e);
  if (level === 'error') console.warn(`[${area}] ${msg}`);
}

export const diag = {
  entries: () => entries.slice(),
  subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  clear() { entries = []; save(); for (const fn of listeners) fn(null); },
  text() {
    return entries.map((e) => `${fmtTime(e.t, true)}  ${e.area.padEnd(7)} ${e.level === 'info' ? '' : `${e.level.toUpperCase()} `}${e.msg}`).join('\n');
  },
};

export function fmtTime(t, withDate = false) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  const time = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  return withDate ? `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${time}` : time;
}

window.addEventListener?.('pagehide', () => { try { localStorage.setItem(KEY, JSON.stringify(entries)); } catch {} });
