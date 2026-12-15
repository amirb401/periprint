import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReset, buildConcentration, buildFeed, buildQuery, buildPrintJob, buildPhomemoJob,
  buildJobPlan, encodeStripe, stripeHeaderLength, buildPowerTimeout, PRINTER_TYPES, MODELS, DOTS_PER_MM,
  parseFirmware, modelFor,
} from '../src/protocol.js';
import { FakePrinter, makeRaster } from './helpers/fakeBle.mjs';

const hex = (u) => Buffer.from(u).toString('hex');

test('reset / concentration / query bytes', () => {
  assert.equal(hex(buildReset()), '10fffe01000000000000000000000000');
  assert.equal(hex(buildConcentration(0)), '10ff100000');
  assert.equal(hex(buildConcentration(1)), '10ff100001');
  assert.equal(hex(buildConcentration(2)), '10ff100002');
  assert.equal(hex(buildConcentration(9)), '10ff100002'); // clamped
  assert.equal(hex(buildConcentration(-3)), '10ff100000');
  assert.equal(hex(buildQuery('battery')), '10ff50f1');
  assert.equal(DOTS_PER_MM, 8);
  assert.equal(MODELS.A6.rowBytes, 48);
});

test('feed splits into <=255-dot commands', () => {
  assert.equal(hex(buildFeed(0)), '');
  assert.equal(hex(buildFeed(60)), '1b4a3c');
  assert.equal(hex(buildFeed(255)), '1b4aff');
  assert.equal(hex(buildFeed(256)), '1b4aff1b4a01');
  assert.equal(hex(buildFeed(600)), '1b4aff1b4aff1b4a5a');
});

test('power timeout matches peripage-python setPowerTimeout (10ff12 + u16 BE, clamp 1..0xfff0)', () => {
  assert.equal(hex(buildPowerTimeout(30)), '10ff12001e');
  assert.equal(hex(buildPowerTimeout(0x1234)), '10ff121234');
  assert.equal(hex(buildPowerTimeout(0)), '10ff120001');
  assert.equal(hex(buildPowerTimeout(1e9)), '10ff12fff0');
});

test('PeriPage stripe = reset + GS v 0 (8-bit sizes) + rows', () => {
  const raster = Uint8Array.from({ length: 2 * 5 }, (_, i) => i + 1);
  const s = encodeStripe('peripage', raster, 2, 1, 3);
  assert.equal(hex(s), '10fffe01000000000000000000000000' + '1d763000' + '02000300' + '030405060708');
  assert.equal(stripeHeaderLength('peripage'), 24);
  assert.throws(() => encodeStripe('peripage', raster, 2, 0, 256), RangeError);
});

test('Phomemo stripe = GS v 0 with 16-bit LE sizes, no reset', () => {
  const raster = new Uint8Array(48 * 256).fill(0xaa);
  const s = encodeStripe('phomemoT02', raster, 48, 0, 256);
  assert.equal(hex(s.subarray(0, 8)), '1d763000' + '3000' + '0001');
  assert.equal(s.length, 8 + 48 * 256);
  assert.equal(stripeHeaderLength('phomemoT02'), 8);
});

test('short raster is padded so the header never lies', () => {
  const s = encodeStripe('peripage', new Uint8Array(3), 2, 0, 4);
  assert.equal(s.length, 24 + 8);
});

test('plan with stripeRows=255 is byte-identical to legacy buildPrintJob', () => {
  for (const height of [1, 254, 255, 256, 600, 1000]) {
    const raster = makeRaster(48, height, height);
    const legacy = buildPrintJob(raster, 48, height, { concentration: 2, feed: 300 });
    const plan = buildJobPlan('peripage', raster, 48, height, { concentration: 2, feedDots: 300, stripeRows: 255 });
    assert.deepEqual(plan.toBytes(), legacy, `height ${height}`);
  }
});

test('Phomemo plan with stripeRows=256 is byte-identical to legacy buildPhomemoJob', () => {
  for (const height of [1, 256, 257, 700]) {
    const raster = makeRaster(48, height, height);
    const legacy = buildPhomemoJob(raster, 48, height, { feed: 80 });
    const plan = buildJobPlan('phomemoT02', raster, 48, height, { feedDots: 80, stripeRows: 256 });
    assert.deepEqual(plan.toBytes(), legacy, `height ${height}`);
  }
});

test('plan shape, defaults and stripe clamping', () => {
  const raster = makeRaster(48, 100);
  const p = buildJobPlan('peripage', raster, 48, 100);
  assert.equal(p.stripeRows, 48);
  assert.equal(hex(p.preamble), hex(buildReset()) + '10ff100001');
  assert.equal(hex(p.postamble), '1b4a3c');
  assert.equal(hex(p.probe), '10ff50f1');
  assert.deepEqual(p.stripes(), [{ fromRow: 0, rowCount: 48 }, { fromRow: 48, rowCount: 48 }, { fromRow: 96, rowCount: 4 }]);
  assert.equal(p.encodeStripe(96).length, 24 + 4 * 48); // clipped to height
  assert.equal(buildJobPlan('peripage', raster, 48, 100, { stripeRows: 9999 }).stripeRows, 255);
  const t = buildJobPlan('phomemoT02', raster, 48, 100);
  assert.equal(hex(t.preamble), '1b40');
  assert.equal(t.probe, null);
});

test('stripes decode to the original raster (fake printer parser), any stripe size', () => {
  for (const type of ['peripage', 'phomemoT02']) {
    for (const sr of [1, 7, 48, 255]) {
      const raster = makeRaster(48, 333, sr);
      const pr = new FakePrinter();
      pr.write(buildJobPlan(type, raster, 48, 333, { stripeRows: sr }).toBytes());
      assert.deepEqual(pr.rasterBytes(), raster, `${type} sr=${sr}`);
      assert.equal(pr.garbage.length, 0);
    }
  }
});

test('PRINTER_TYPES gained buildPlan + keepAliveQuery, kept legacy fields', () => {
  assert.equal(hex(PRINTER_TYPES.peripage.keepAliveQuery), '10ff50f1');
  assert.equal(PRINTER_TYPES.phomemoT02.keepAliveQuery, null);
  for (const t of Object.values(PRINTER_TYPES)) {
    assert.equal(typeof t.buildPlan, 'function');
    assert.equal(typeof t.buildJob, 'function');
    assert.ok(Array.isArray(t.namePrefixes));
  }
  const raster = makeRaster(48, 10);
  assert.equal(PRINTER_TYPES.peripage.buildPlan(raster, 48, 10, {}).type, 'peripage');
  assert.equal(PRINTER_TYPES.phomemoT02.buildPlan(raster, 48, 10, {}).type, 'phomemoT02');
});

test('MODELS carry dpm + rowScale (A6+ measured on V1.12_304dpi)', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(MODELS).map(([k, m]) => [k, [m.dpm, m.rowScale]])), {
    A6: [8, 1], 'A6+': [12, 0.5], A40: [8, 1], 'A40+': [8, 1], T02: [8, 1],
  });
  for (const m of Object.values(MODELS)) assert.equal(m.rowBytes * 8, m.width);
});

test('parseFirmware handles strings and raw reply bytes', () => {
  assert.deepEqual(parseFirmware('V1.12_304dpi'), { version: 'V1.12', dpi: 304 });
  assert.deepEqual(parseFirmware(Uint8Array.from(Buffer.from('\x00\x01V1.11_203dpi\r\n'))), { version: 'V1.11', dpi: 203 });
  assert.deepEqual(parseFirmware('V2.11_304dpi'), { version: 'V2.11', dpi: 304 });
  assert.deepEqual(parseFirmware('203dpi'), { version: null, dpi: 203 });
  assert.equal(parseFirmware('PeriPage+0204'), null);
  assert.equal(parseFirmware(new Uint8Array(0)), null);
  assert.equal(parseFirmware(null), null);
});

test('modelFor maps dpi / width to a MODELS key', () => {
  assert.equal(modelFor('peripage', { dpi: 304 }), 'A6+');
  assert.equal(modelFor('peripage', { dpi: 203 }), 'A6');
  assert.equal(modelFor('peripage', parseFirmware('V1.12_304dpi')), 'A6+');
  assert.equal(modelFor('peripage', { width: 1728 }), 'A40');
  assert.equal(modelFor('peripage', { width: 576, dpi: 203 }), 'A6+'); // width wins
  assert.equal(modelFor('peripage', { dpi: 999 }), null);
  assert.equal(modelFor('phomemoT02', { dpi: 203 }), 'T02');
  assert.equal(modelFor('mystery', { dpi: 203 }), null);
});

test('app framing matches the official PeriPage iOS app byte layout', async () => {
  const { buildJobPlan } = await import('../src/protocol.js');
  const rb = 72, h = 300;
  const raster = new Uint8Array(rb * h).map((_, i) => i & 0xff);
  const plan = buildJobPlan('peripage', raster, rb, h, { framing: 'app', concentration: 1, feedDots: 96 });
  const b = plan.toBytes();
  const hexOf = (u) => Array.from(u, (x) => x.toString(16).padStart(2, '0')).join('');
  assert.equal(hexOf(b.subarray(0, 9)), '10ff10000110fffe01');
  assert.ok(b.subarray(9, 9 + 1024).every((x) => x === 0));
  assert.equal(hexOf(b.subarray(1033, 1041)), '1d76300048002c01'); // 72 bytes, 300 rows, one block
  assert.deepEqual(b.subarray(1041, 1041 + rb * h), raster);
  assert.equal(hexOf(b.subarray(b.length - 7)), '1b4a6010fffe45');
  assert.equal(b.length, 9 + 1024 + 8 + rb * h + 3 + 4);
  assert.equal(plan.stripes().length, 1);
  assert.equal(plan.stripeRows, h);
  assert.equal(plan.headerLength, 8);
});
