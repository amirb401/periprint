// node --test tests/bidi.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { graphemes, graphemesFallback, visualOrder, visualString, paragraphDirection, detectScripts, scriptOf } from '../src/bidi.js';

const vis = (s, o) => visualOrder(s, o).text;

test('pure Hebrew is reversed', () => {
  assert.equal(vis('שלום'), 'םולש');
  assert.equal(visualOrder('שלום').direction, 'rtl');
});

test('Hebrew + number: number stays LTR, sits on the left', () => {
  assert.equal(vis('שלום 123'), '123 םולש');
  assert.equal(vis('7 אהבה'), 'הבהא 7');
  assert.equal(paragraphDirection('7 אהבה'), 'rtl'); // digits are not strong
});

test('decimal number with separator and trailing punctuation in RTL', () => {
  assert.equal(vis('אני אוהב את 3.14!'), '!3.14 תא בהוא ינא');
  assert.equal(vis('בשעה 12:30'), '12:30 העשב');
  assert.equal(vis('1,000 ש"ח'), 'ח"ש 1,000');
});

test('brackets are mirrored in RTL', () => {
  assert.equal(vis('(שלום)'), '(םולש)');
  assert.equal(vis('[אב]'), '[בא]');
  assert.equal(vis('(abc)'), '(abc)');
});

test('mixed LTR paragraph with a Hebrew word', () => {
  assert.equal(vis('LOVE אהבה'), 'LOVE הבהא');
  // UAX#9: a number after a Hebrew word joins the RTL run (browsers show the same)
  assert.equal(vis('I ❤ אהבה 2'), 'I ❤ 2 הבהא');
  assert.equal(vis('אהבה LOVE'), 'LOVE הבהא');
});

test('explicit direction overrides auto', () => {
  assert.equal(vis('123 abc', { direction: 'rtl' }), 'abc 123');
  assert.equal(vis('שלום', { direction: 'ltr' }), 'םולש');
  assert.equal(vis('7 אהבה', { direction: 'ltr' }), '7 הבהא');
});

test('niqqud stays attached to its letter (Segmenter and fallback)', () => {
  const word = 'שָׁלוֹם';
  for (const split of [graphemes, graphemesFallback]) {
    const g = split(word);
    assert.equal(g.length, 4);
    assert.equal(g.join(''), word);
  }
  const items = visualOrder(word).items;
  assert.deepEqual(items.map((x) => x.g), ['ם', 'וֹ', 'ל', 'שָׁ']);
  assert.equal(items.map((x) => x.g).join(''), 'םוֹלשָׁ');
});

test('LTR text is unchanged, logical indices are kept', () => {
  assert.equal(vis('HELLO 123'), 'HELLO 123');
  const it = visualOrder('אב').items;
  assert.deepEqual(it.map((x) => x.logical), [1, 0]);
  assert.ok(it.every((x) => x.rtl));
  assert.equal(vis(''), '');
});

test('trailing spaces stay at the paragraph end (the left side in RTL)', () => {
  assert.equal(vis('שלום  '), '  םולש');
  assert.equal(vis('abc  '), 'abc  ');
});

test('multi-line: each line is its own paragraph', () => {
  assert.equal(visualString('שלום\n123\nabc אב'), 'םולש\n123\nabc בא');
});

test('detectScripts / scriptOf', () => {
  assert.deepEqual(detectScripts('LOVE אהבה 7!'), ['hebrew', 'latin', 'digit']);
  assert.deepEqual(detectScripts('  ?!'), []);
  assert.equal(scriptOf('שָׁ'), 'hebrew');
  assert.equal(scriptOf('ך'), 'hebrew');
  assert.equal(scriptOf('é'), 'latin');
  assert.equal(scriptOf('5'), 'digit');
  assert.equal(scriptOf('?'), 'common');
});
