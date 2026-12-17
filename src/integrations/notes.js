// Notes routine (pure logic, Node-testable). The performer types words line by
// line in a fake notes app; typing "." right after the last word prints that
// word. The "." is only a trigger: it is removed from the note.

// Letters, digits, and in-word joiners (rock-star, don't).
const WORD_CHARS = /[\p{L}\p{N}\p{M}]+(?:['’\-־][\p{L}\p{N}\p{M}]+)*/gu;

// The last word on the last non-empty line, without punctuation.
export function lastWord(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const line = lines[lines.length - 1] || '';
  const words = line.match(WORD_CHARS);
  return words ? words[words.length - 1] : '';
}

// True when the edit from `prev` to `next` is a "." typed right after a word at
// the end of the note. Keyboards may add a space after the period, or replace an
// autocorrected word together with the period, so compare without trailing
// whitespace.
export function periodFired(prev, next) {
  if (next.length <= prev.length) return false;
  const p = prev.trimEnd();
  const n = next.trimEnd();
  if (n === p || !n.endsWith('.') || p.endsWith('.')) return false;
  const before = n.slice(0, -1);
  if (!before || /[\s.]$/u.test(before)) return false;
  return !!lastWord(before);
}

// The note without the trigger "." (and any space the keyboard added after it).
export function stripTrigger(text) {
  return text.replace(/\.\s*$/u, '');
}

// Demo notes shown on the "All notes" home: one per line, "Title: body" or just
// a body.
export function parseDemoNotes(src) {
  return String(src || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
    const i = l.indexOf(':');
    return i > 0 ? { title: l.slice(0, i).trim(), body: l.slice(i + 1).trim() } : { title: '', body: l };
  });
}

// The toolbar checkbox doubles as a print light: empty = nothing printing,
// dot = on its way, tick = on paper. Statuses come from the local print queue
// (queued/sending/paused/done) or from the relay when this phone is a remote
// (pending/received/printing/printed). Failed or cancelled goes back to empty.
const BUSY = new Set(['queued', 'sending', 'paused', 'pending', 'received', 'printing']);
const DONE = new Set(['done', 'printed']);
export function printMark(status) {
  return DONE.has(status) ? 'done' : BUSY.has(status) ? 'busy' : 'idle';
}
