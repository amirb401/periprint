import test from 'node:test';
import assert from 'node:assert/strict';
import { lastWord, periodFired, parseDemoNotes, stripTrigger, printMark } from '../src/integrations/notes.js';

test('lastWord: last word of the last non-empty line, punctuation stripped', () => {
  assert.equal(lastWord('apple\nbanana\ncherry.'), 'cherry');
  assert.equal(lastWord('apple\nbig red car.'), 'car');
  assert.equal(lastWord('apple\ncherry.\n'), 'cherry');
  assert.equal(lastWord('apple\ncherry. '), 'cherry');
  assert.equal(lastWord('rock-star.'), 'rock-star');
  assert.equal(lastWord('don\'t.'), 'don\'t');
  assert.equal(lastWord('42.'), '42');
  assert.equal(lastWord('תפוח\nבננה.'), 'בננה');
  assert.equal(lastWord('"quoted"!.'), 'quoted');
  assert.equal(lastWord('.'), '');
  assert.equal(lastWord(''), '');
});

test('periodFired: a "." typed at the end of a word fires', () => {
  assert.equal(periodFired('apple\ncherry', 'apple\ncherry.'), true);
  // Samsung keyboard adds a space after the period
  assert.equal(periodFired('apple\ncherry', 'apple\ncherry. '), true);
  // keyboard swaps the autocorrected word and the period in one go
  assert.equal(periodFired('apple\ncherr', 'apple\ncherry. '), true);
});

test('periodFired: does not fire on other edits', () => {
  assert.equal(periodFired('apple', 'apple\n'), false);
  assert.equal(periodFired('apple.', 'apple. '), false);        // just a space after an old period
  assert.equal(periodFired('apple.', 'apple..'), false);        // second dot
  assert.equal(periodFired('apple\n', 'apple\n.'), false);       // dot with no word
  assert.equal(periodFired('apple. ', 'apple.'), false);        // deleting
  assert.equal(periodFired('apple.x', 'apple.'), false);        // deleting back to a period
  assert.equal(periodFired('a.b', 'a.b'), false);
  assert.equal(periodFired('x', 'e.g'), false);                 // dot in the middle
});

test('parseDemoNotes: one note per line, "Title: body"', () => {
  assert.deepEqual(parseDemoNotes('Shopping: milk, eggs\n\nIdeas\n  Trip:  Rome  '), [
    { title: 'Shopping', body: 'milk, eggs' },
    { title: '', body: 'Ideas' },
    { title: 'Trip', body: 'Rome' },
  ]);
  assert.deepEqual(parseDemoNotes(''), []);
});

test('stripTrigger: removes the trigger "." and anything the keyboard added after it', () => {
  assert.equal(stripTrigger('Ocean\nWatermelon.'), 'Ocean\nWatermelon');
  assert.equal(stripTrigger('Ocean\nWatermelon. '), 'Ocean\nWatermelon');
  assert.equal(stripTrigger('Ocean\nWatermelon'), 'Ocean\nWatermelon');
});

test('printMark: checkbox state from a job status (local queue or relay)', () => {
  for (const s of ['queued', 'sending', 'paused', 'pending', 'received', 'printing']) assert.equal(printMark(s), 'busy', s);
  for (const s of ['done', 'printed']) assert.equal(printMark(s), 'done', s);
  for (const s of ['failed', 'cancelled', undefined, null, '']) assert.equal(printMark(s), 'idle', String(s));
});
