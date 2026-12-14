// node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normaliseSample, composeHandwriting, missingChars, addSample, emptyGlyphSet, glyphSetBytes, rdp, BASELINE, CAPLINE, CHARSETS,
} from '../src/handwriting.js';

// A fake finger recording: dense, slightly noisy polyline strokes on a 300×300
// pad (baseline at y=240, cap line at y=30), like real pointer events (~1 px apart).
function fakeRecording(ch, variant = 0, pad = 300) {
  const segs = {
    // seven-segment-ish skeletons in pad units (x 0..1 of glyph width, y cap..base)
    a: [[0, 0], [1, 0]], b: [[1, 0], [1, 0.5]], c: [[1, 0.5], [1, 1]], d: [[1, 1], [0, 1]],
    e: [[0, 1], [0, 0.5]], f: [[0, 0.5], [0, 0]], g: [[0, 0.5], [1, 0.5]], x: [[0, 0], [1, 1]],
  };
  const code = ch.charCodeAt(0);
  const keys = Object.keys(segs).filter((_, i) => (code >> i) & 1 || i === 0);
  let s = (code * 7919 + variant * 104729) >>> 0;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const gw = 120 + variant * 6, x0 = 60 + variant * 3, top = 30, base = 240;
  return keys.map((k) => {
    const [[ax, ay], [bx, by]] = segs[k];
    const pts = [];
    const n = 160;
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      pts.push({
        x: x0 + (ax + (bx - ax) * t) * gw + (rnd() - 0.5) * 1.2 + Math.sin(t * 6) * 2,
        y: top + (ay + (by - ay) * t) * (base - top) + (rnd() - 0.5) * 1.2,
        pressure: 0.5,
      });
    }
    return pts;
  });
}

function fullSet(chars, samples = 3) {
  let set = emptyGlyphSet();
  for (const ch of chars) for (let v = 0; v < samples; v++) set = addSample(set, ch, normaliseSample(fakeRecording(ch, v), { width: 300, height: 300 }));
  return set;
}
const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

test('rdp keeps endpoints and drops collinear points', () => {
  const line = Array.from({ length: 50 }, (_, i) => [i / 49, 0.5]);
  assert.deepEqual(rdp(line, 0.001), [line[0], line[49]]);
  const corner = [[0, 0], [0.5, 0], [1, 0], [1, 0.5], [1, 1]];
  assert.deepEqual(rdp(corner, 0.001), [[0, 0], [1, 0], [1, 1]]);
});

test('normaliseSample: em box, baseline 0.8, leftmost ink at x=0, no constant pressure', () => {
  const smp = normaliseSample(fakeRecording('7'), { width: 300, height: 300 });
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const s of smp.strokes) for (const p of s) {
    assert.equal(p.length, 2, 'constant pressure dropped');
    minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
    minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
  }
  assert.ok(Math.abs(minX) < 1e-9);
  assert.ok(Math.abs(maxX - smp.w) < 0.002);
  assert.ok(Math.abs(maxY - BASELINE) < 0.02, `bottom ${maxY}`);
  assert.ok(Math.abs(minY - CAPLINE) < 0.02, `top ${minY}`);
  const pts = smp.strokes.reduce((a, s) => a + s.length, 0);
  assert.ok(pts < 120, `simplified to ${pts} points`);
});

test('normaliseSample keeps varying pressure and accepts [x,y,p] arrays', () => {
  const smp = normaliseSample([[[10, 10, 0.1], [50, 200, 0.9], [100, 20, 0.4]]], { width: 300, height: 300 });
  assert.deepEqual(smp.strokes[0].map((p) => p.length), [3, 3, 3]);
  assert.equal(smp.strokes[0][1][2], 0.9);
  assert.equal(normaliseSample([], { width: 1, height: 1 }), null);
  assert.equal(normaliseSample([[{ x: NaN, y: 1 }]], { width: 1, height: 1 }), null);
  const dot = normaliseSample([[{ x: 5, y: 5 }]], { width: 10, height: 10 });
  assert.equal(dot.strokes[0].length, 1);
  assert.ok(dot.w > 0);
});

test('a full 0-9 A-Z set with 3 samples each stays under 150 KB', () => {
  const set = fullSet(ALNUM, 3);
  const bytes = glyphSetBytes(set);
  assert.ok(bytes < 150 * 1024, `${bytes} bytes`);
  assert.equal(Object.keys(set.glyphs).length, 36);
  assert.deepEqual(JSON.parse(JSON.stringify(set)), set);
});

test('addSample keeps the newest maxSamples', () => {
  let set = emptyGlyphSet();
  for (let i = 0; i < 7; i++) set = addSample(set, '1', { w: i + 1, strokes: [[[0, 0]]] }, 5);
  assert.deepEqual(set.glyphs['1'].map((s) => s.w), [3, 4, 5, 6, 7]);
});

test('missingChars ignores whitespace, dedupes, falls back across case', () => {
  const set = fullSet('17A', 1);
  assert.deepEqual(missingChars('7 1 a b? 7b', set), ['b', '?']);
  assert.deepEqual(missingChars('', set), []);
});

test('compose: deterministic for a seed, different for another seed', () => {
  const set = fullSet('1234567', 3);
  const a = composeHandwriting('777', set, { seed: 42 });
  const b = composeHandwriting('777', set, { seed: 42 });
  const c = composeHandwriting('777', set, { seed: 43 });
  assert.deepEqual(a, b);
  assert.notDeepEqual(a.strokes, c.strokes);
});

test('compose: a repeated character is never drawn identically twice in a row', () => {
  const set = fullSet('7', 3);
  for (let seed = 1; seed < 40; seed++) {
    const r = composeHandwriting('7777', set, { seed, variation: 0 });
    // with variation 0 the only difference between glyphs is the sample used
    const perGlyph = [];
    const strokesPer = set.glyphs['7'][0].strokes.length; // all fake samples of '7' share stroke count
    for (let g = 0; g < 4; g++) perGlyph.push(r.strokes.slice(g * strokesPer, (g + 1) * strokesPer));
    for (let g = 1; g < 4; g++) {
      const norm = (gl) => JSON.stringify(gl.map((s) => s.map(([x, y]) => [Math.round((x - gl[0][0][0]) * 1e3), Math.round(y * 1e3)])));
      assert.notEqual(norm(perGlyph[g]), norm(perGlyph[g - 1]), `seed ${seed} glyph ${g}`);
    }
  }
});

test('compose: each line centred on x=0, baselines lineSpacing apart', () => {
  const set = fullSet('123456789', 2);
  const r = composeHandwriting('12\n3456789', set, { seed: 5, lineSpacing: 1.3, variation: 0 });
  const lines = [[], []];
  for (const s of r.strokes) for (const p of s) lines[p[1] < (BASELINE + CAPLINE + 1.3) / 2 ? 0 : 1].push(p);
  for (const pts of lines) {
    const xs = pts.map((p) => p[0]);
    assert.ok(Math.abs(Math.min(...xs) + Math.max(...xs)) < 1e-9, 'centred');
  }
  const maxY0 = Math.max(...lines[0].map((p) => p[1])), maxY1 = Math.max(...lines[1].map((p) => p[1]));
  assert.ok(Math.abs(maxY1 - maxY0 - 1.3) < 0.02);
  assert.ok(lines[1].length > lines[0].length);
  assert.ok(r.bbox.w > 0 && r.bbox.h > 1.3);
});

test('compose: unknown chars become fallbacks inside the bbox and are reported', () => {
  const set = fullSet('12', 2);
  const r = composeHandwriting('1?2', set, { seed: 3 });
  assert.deepEqual(r.missing, ['?']);
  assert.equal(r.fallbacks.length, 1);
  const f = r.fallbacks[0];
  assert.equal(f.ch, '?');
  assert.ok(f.x >= r.bbox.x0 && f.x + f.w <= r.bbox.x1);
  assert.ok(Math.abs(f.y - BASELINE) < 1e-9);
  const empty = composeHandwriting('   ', set, {});
  assert.equal(empty.bbox, null);
  const allMissing = composeHandwriting('??', emptyGlyphSet(), {});
  assert.equal(allMissing.fallbacks.length, 2);
  assert.ok(allMissing.bbox);
});

// One distinct, recognisable sample per char: a vertical bar whose x-width
// encodes the char index, so glyph order can be read back from the strokes.
function idSet(chars) {
  let set = emptyGlyphSet();
  [...chars].forEach((ch, i) => {
    set = addSample(set, ch, { w: 0.1 + i * 0.01, strokes: [[[0, 0.1], [0, 0.8]], [[0, 0.8], [0.1 + i * 0.01, 0.8]]] });
  });
  return set;
}
const glyphWidths = (r) => {
  // strokes come in pairs per glyph; second stroke is the horizontal foot
  const out = [];
  for (let i = 1; i < r.strokes.length; i += 2) {
    const f = r.strokes[i];
    out.push(Math.round((Math.abs(f[1][0] - f[0][0])) * 100));
  }
  return out;
};

test('CHARSETS: Hebrew includes all 27 letters incl. final forms as distinct keys', () => {
  assert.equal([...CHARSETS.hebrew].length, 27);
  for (const f of 'ךםןףץ') assert.ok(CHARSETS.hebrew.includes(f));
  assert.equal(CHARSETS.digits, '0123456789');
  assert.equal(CHARSETS.latinUpper.length, 26);
});

test('compose: Hebrew is laid out in visual order (right-to-left reading)', () => {
  const chars = 'שלוםאהב';
  const set = idSet(chars);
  const r = composeHandwriting('שלום', set, { seed: 1, scatter: 0, variation: 0 });
  // leftmost glyph first: ם ו ל ש
  assert.deepEqual(glyphWidths(r), ['ם', 'ו', 'ל', 'ש'].map((c) => 10 + chars.indexOf(c)));
  const mixed = composeHandwriting('7 אהב', idSet('7אהב'), { seed: 1, scatter: 0, variation: 0 });
  // RTL paragraph: "בהא 7" visually -> ב ה א then 7 at the right end
  assert.deepEqual(glyphWidths(mixed), ['ב', 'ה', 'א', '7'].map((c) => 10 + '7אהב'.indexOf(c)));
});

test('compose: final forms are separate keys; niqqud falls back to the base letter', () => {
  const set = idSet('מם');
  const r = composeHandwriting('מם', set, { seed: 1, scatter: 0, variation: 0 });
  assert.deepEqual(glyphWidths(r), [11, 10]); // visual: ם then מ
  assert.deepEqual(missingChars('שָׁלוֹם', idSet('שלום')), []);
  assert.deepEqual(missingChars('שָׁלוֹם ך', idSet('שלום')), ['ך']);
  assert.deepEqual(missingChars('(א)', idSet('א(')), []); // ')' mirrors a recorded '('
});

test('compose: scatter 0 + variation 0 is perfectly aligned; scatter moves glyphs deterministically', () => {
  const set = fullSet('1234567', 2);
  const flat = composeHandwriting('1234567', set, { seed: 9, scatter: 0, variation: 0 });
  const bottoms = [];
  for (let i = 0; i < flat.strokes.length; i++) bottoms.push(Math.max(...flat.strokes[i].map((p) => p[1])));
  assert.ok(Math.max(...bottoms) - BASELINE < 0.02);
  const a = composeHandwriting('1234567', set, { seed: 9, scatter: 100 });
  const b = composeHandwriting('1234567', set, { seed: 9, scatter: 100 });
  assert.deepEqual(a, b);
  assert.notDeepEqual(a.strokes, flat.strokes);
});

test('compose: neighbouring glyphs never overlap, at any scatter, LTR and RTL', () => {
  const set = fullSet('0123456789', 3);
  let hset = emptyGlyphSet();
  for (const ch of 'אבגדהוזחטי') for (let v = 0; v < 3; v++) hset = addSample(hset, ch, normaliseSample(fakeRecording(String.fromCharCode(48 + 'אבגדהוזחטי'.indexOf(ch)), v), { width: 300, height: 300 }));
  for (const [txt, gs] of [['0123456789', set], ['אבגדהוזחטי', hset]]) {
    for (const scatter of [0, 25, 100]) {
      for (let seed = 1; seed <= 15; seed++) {
        const r = composeHandwriting(txt, gs, { seed, scatter, letterSpacing: 0.1 });
        // group strokes into glyphs by the gaps in sorted x-extents
        const boxes = [];
        let i = 0;
        // compose emits a glyph's strokes consecutively; rebuild glyph boxes from the samples' stroke counts
        const visual = /[\u0590-\u05FF]/.test(txt) ? [...txt].reverse() : [...txt]; // strokes are emitted in visual order
        for (const it of visual.map((c) => gs.glyphs[c][0].strokes.length)) {
          const st = r.strokes.slice(i, i + it); i += it;
          const xs = st.flat().map((p) => p[0]);
          boxes.push([Math.min(...xs), Math.max(...xs)]);
        }
        boxes.sort((p, q) => p[0] - q[0]);
        for (let k = 1; k < boxes.length; k++) {
          assert.ok(boxes[k][0] - boxes[k - 1][1] >= 0.05 - 1e-9, `${txt} scatter ${scatter} seed ${seed}: gap ${(boxes[k][0] - boxes[k - 1][1]).toFixed(3)}`);
        }
      }
    }
  }
});
