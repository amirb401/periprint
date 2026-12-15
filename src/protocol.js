// PeriPage protocol encoder.
//
// Byte sequences ported verbatim from bitrate16/peripage-python
// (GPLv3 — https://github.com/bitrate16/peripage-python). The printer speaks an
// ESC/POS-flavoured protocol; the same bytes that library sends over Bluetooth
// Classic SPP work 1:1 over the BLE "Transparent UART" characteristic.

// Per-model specs: bytes per row (row_width / 8), pixel width, `dpm` = dots
// per mm across the head, and `rowScale` = raster rows the printer needs per
// square pixel along the paper. The A6+ advances 1/6 mm per raster row (ESC J
// feed units are 1/12 mm), i.e. rows are double-height relative to its
// 12 dots/mm across, so a square image needs 0.5 rows per px — measured on a
// PeriPage A6+ with firmware V1.12_304dpi; treat it as a default the UI lets
// the user override in settings. The render layer does the resampling; these
// are metadata only.
export const MODELS = {
  A6:    { rowBytes: 48,  width: 384,  dpm: 8,  rowScale: 1   },
  'A6+': { rowBytes: 72,  width: 576,  dpm: 12, rowScale: 0.5 },
  A40:   { rowBytes: 216, width: 1728, dpm: 8,  rowScale: 1   },
  'A40+':{ rowBytes: 231, width: 1848, dpm: 8,  rowScale: 1   },
  // Phomemo T02 — 203 dpi, 384-dot head (same width as the A6).
  T02:   { rowBytes: 48,  width: 384,  dpm: 8,  rowScale: 1   },
};

// Parse a firmware reply (raw bytes from ask(buildQuery('firmware')) or a
// string) such as "V1.12_304dpi" → { version: 'V1.12', dpi: 304 }.
// Returns null if no dpi can be found.
export function parseFirmware(input) {
  if (input == null) return null;
  let s = typeof input === 'string' ? input : String.fromCharCode(...input);
  s = s.replace(/[^\x20-\x7e]/g, ' ');
  const m = s.match(/(V?\d+(?:\.\d+)*)?[_\s-]*(\d{3})\s*dpi/i);
  if (!m) return null;
  return { version: m[1] || null, dpi: Number(m[2]) };
}

// Pick the MODELS key for a printer type from what we learned about it
// (firmware dpi and/or known head width). Returns null if undecidable.
export function modelFor(type, { dpi, width } = {}) {
  if (type === 'phomemoT02' || type === 'phomemo' || type === 'T02') return 'T02';
  if (type !== 'peripage' && type != null) return null;
  if (width) {
    const hit = ['A6', 'A6+', 'A40', 'A40+'].find((k) => MODELS[k].width === width);
    if (hit) return hit;
  }
  if (dpi === 304 || dpi === 300) return 'A6+';
  if (dpi === 203 || dpi === 200) return 'A6';
  return null;
}

// Read-only info queries. Each is sent, and the reply arrives on the notify
// characteristic. NOTE: `full` corrupts the next image print, so we avoid it
// during normal printing and only expose it for diagnostics.
export const QUERIES = {
  name:     '10ff3011', // e.g. "PeriPage+DF7A"
  firmware: '10ff20f1', // e.g. "V2.11_304dpi"
  serial:   '10ff20f2', // e.g. "A6491571121"
  battery:  '10ff50f1', // bytes[2] = { 0, percentage }
  hardware: '10ff3010', // chip / build string
  full:     '10ff70f100',
};

function hex(s) {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}

function concat(chunks) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

// Required after every (re)connect, and before each raster chunk.
export const buildReset = () => hex('10fffe01000000000000000000000000');

// concentration: 0 (light) .. 2 (dark)
export function buildConcentration(level) {
  const c = Math.max(0, Math.min(2, level | 0));
  return hex('10ff1000' + c.toString(16).padStart(2, '0'));
}

// Feed blank paper by `dots`. The command carries one byte (max 255), so longer
// feeds are emitted as several commands.
export function buildFeed(dots) {
  let remaining = Math.max(0, dots | 0);
  const parts = [];
  while (remaining > 0) {
    const s = Math.min(0xff, remaining);
    parts.push(concat([hex('1b4a'), Uint8Array.of(s)]));
    remaining -= s;
  }
  return concat(parts);
}

// 203 dpi printers print 8 dots per millimetre.
export const DOTS_PER_MM = 8;

export const buildQuery = (name) => hex(QUERIES[name] ?? name);

// Assemble a full print job from a raster bitmap.
// raster: Uint8Array of length height*rowBytes, 8 px/byte, MSB = leftmost,
//         bit 1 = burn a black dot.
export function buildPrintJob(raster, rowBytes, height, opts = {}) {
  const { concentration = 1, feed = 60 } = opts;
  const parts = [buildReset(), buildConcentration(concentration)];

  // The protocol carries height as a single byte, so split into <=255-row chunks.
  for (let y = 0; y < height; y += 0xff) {
    const chunkH = Math.min(0xff, height - y);
    parts.push(buildReset());
    parts.push(concat([
      hex('1d763000'),
      Uint8Array.of(rowBytes & 0xff),
      hex('00'),
      Uint8Array.of(chunkH & 0xff),
      hex('00'),
    ]));
    parts.push(raster.subarray(y * rowBytes, (y + chunkH) * rowBytes));
  }

  if (feed > 0) parts.push(buildFeed(feed));
  return concat(parts);
}

// ---------------------------------------------------------------------------
// Phomemo T02 — plain ESC/POS. Confirmed working on real T02 hardware
// (2026-06-24). Unlike PeriPage it has no 10ff… reset or
// concentration commands; it just wants `ESC @` to initialise, then the
// standard `GS v 0` raster image, then a paper feed. The raster framing is the
// same GS v 0 the PeriPage path uses, so the bitmap packing is shared.
//   ESC @            -> 1b 40           (initialise / clear)
//   GS v 0 m xL xH yL yH <data>         (print raster bit image)
//   ESC J n          -> 1b 4a nn        (feed n dots) — reused via buildFeed()
// raster: same format as buildPrintJob (8 px/byte, MSB leftmost, bit 1 = burn).
export function buildPhomemoJob(raster, rowBytes, height, opts = {}) {
  const { feed = 60 } = opts; // dots; concentration isn't supported by the T02
  const parts = [hex('1b40')];

  // GS v 0 carries width/height as little-endian 16-bit, but very tall single
  // blocks can overrun the printer's buffer, so split into <=256-row stripes.
  for (let y = 0; y < height; y += 0x100) {
    const chunkH = Math.min(0x100, height - y);
    parts.push(concat([
      hex('1d763000'),
      Uint8Array.of(rowBytes & 0xff, (rowBytes >> 8) & 0xff),
      Uint8Array.of(chunkH & 0xff, (chunkH >> 8) & 0xff),
    ]));
    parts.push(raster.subarray(y * rowBytes, (y + chunkH) * rowBytes));
  }

  if (feed > 0) parts.push(buildFeed(feed));
  return concat(parts);
}

// ---------------------------------------------------------------------------
// Auto power-off. Verified against bitrate16/peripage-python
// `Printer.setPowerTimeout()` (peripage/__init__.py):
//   timeout = max(min(0xfff0, timeout), 0x0001)
//   request = bytes.fromhex('10ff12') + int.to_bytes(timeout, 2, 'big')
// i.e. `10 ff 12 HI LO`, minutes, big-endian, clamped to 1..0xfff0 (there is no
// "never" value — 0xfff0 min ≈ 45 days is the practical "off"). The library
// sends it with askPrinter(), so the printer answers on notify; send it with
// transport.ask() (or write() and ignore the reply). PeriPage only.
export const POWER_TIMEOUT_MAX = 0xfff0;
export function buildPowerTimeout(minutes) {
  const m = Math.max(1, Math.min(POWER_TIMEOUT_MAX, Math.round(Number(minutes) || 0)));
  return Uint8Array.of(0x10, 0xff, 0x12, (m >> 8) & 0xff, m & 0xff);
}

// ---------------------------------------------------------------------------
// Resumable (segmented) jobs.
//
// A job is split into: preamble (sent at the start AND again after every
// reconnect), N self-contained raster "stripes", and a postamble (feed).
// Each stripe is a complete `GS v 0` block, so after a stripe is acknowledged
// the printer's parser is guaranteed to be idle again — that's what makes
// resume possible at stripe granularity (see src/core/printQueue.js).
//
//   PeriPage stripe = reset(16) + `1d 76 30 00 rb 00 h 00`(8) + rows   (h <= 255)
//   Phomemo  stripe =             `1d 76 30 00 xL xH yL yH`(8) + rows  (h <= 256)
//
// With stripeRows=255 (PeriPage) / 256 (Phomemo) the concatenation
// preamble + stripes + postamble is byte-identical to buildPrintJob() /
// buildPhomemoJob() (asserted in tests/protocol.test.mjs) — the legacy
// encoders are just the "one big plan" special case.

const STRIPE_LIMITS = { peripage: 0xff, phomemoT02: 0x100 };
const HEADER_LENGTHS = { peripage: 16 + 8, phomemoT02: 8 };

function normType(type) {
  if (type === 'phomemo' || type === 'phomemoT02' || type === 'T02') return 'phomemoT02';
  if (type === 'peripage' || type == null) return 'peripage';
  throw new Error(`Unknown printer type: ${type}`);
}

// Bytes of framing in front of the row data of every stripe.
export const stripeHeaderLength = (type) => HEADER_LENGTHS[normType(type)];

// Encode rows [fromRow, fromRow + rowCount) of `raster` as one self-contained stripe.
export function encodeStripe(type, raster, rowBytes, fromRow, rowCount) {
  const t = normType(type);
  if (rowCount < 1 || rowCount > STRIPE_LIMITS[t]) {
    throw new RangeError(`stripe of ${rowCount} rows out of range for ${t}`);
  }
  const start = fromRow * rowBytes;
  const len = rowCount * rowBytes;
  let rows = raster.subarray(start, start + len);
  if (rows.length < len) { // short raster: pad with blank rows so the header never lies
    const padded = new Uint8Array(len);
    padded.set(rows);
    rows = padded;
  }
  const header = t === 'peripage'
    ? concat([buildReset(), hex('1d763000'), Uint8Array.of(rowBytes & 0xff, 0, rowCount & 0xff, 0)])
    : concat([hex('1d763000'), Uint8Array.of(rowBytes & 0xff, (rowBytes >> 8) & 0xff, rowCount & 0xff, (rowCount >> 8) & 0xff)]);
  return concat([header, rows]);
}

// Build a resumable job plan. `type` is a PRINTER_TYPES key ('peripage' |
// 'phomemoT02'). feedDots = blank paper fed after the image (dots).
export function buildJobPlan(type, raster, rowBytes, height, opts = {}) {
  const t = normType(type);
  const { concentration = 1, feedDots = 60, stripeRows = 48, framing = 'classic' } = opts;
  if (t === 'peripage' && framing === 'app') return buildAppJobPlan(raster, rowBytes, height, { concentration, feedDots });
  const sr = Math.max(1, Math.min(STRIPE_LIMITS[t], stripeRows | 0 || 48));
  const preamble = t === 'peripage'
    ? concat([buildReset(), buildConcentration(concentration)])
    : hex('1b40');
  const postamble = buildFeed(feedDots);
  const plan = {
    type: t,
    preamble,
    postamble,
    raster,
    rowBytes,
    height,
    stripeRows: sr,
    headerLength: HEADER_LENGTHS[t],
    // A harmless query the printer answers when its parser is idle (used by the
    // queue's 'probe' recovery strategy and as a keep-alive). null = none.
    probe: t === 'peripage' ? buildQuery('battery') : null,
    encodeStripe(fromRow, rowCount = sr) {
      return encodeStripe(t, raster, rowBytes, fromRow, Math.min(rowCount, height - fromRow));
    },
    stripes() {
      const out = [];
      for (let y = 0; y < height; y += sr) out.push({ fromRow: y, rowCount: Math.min(sr, height - y) });
      return out;
    },
    // Whole job as one buffer (non-resumable path / tests).
    toBytes() {
      return concat([preamble, ...plan.stripes().map((s) => plan.encodeStripe(s.fromRow, s.rowCount)), postamble]);
    },
  };
  return plan;
}

// PeriPage "app" framing: byte layout the official PeriPage iOS app sends on
// current firmware (PacketLogger capture, github.com/elkusbry/peripage-tool,
// docs/runbooks/peripage-protocol-change.md):
//
//   10ff1000 <c> | 10fffe01 | 1024 x 00 | 1d763000 xL xH yL yH <rows> | 1b4a 60 | 10fffe45
//
// One raster block with a 16-bit height (no 255-row split, no per-block reset)
// and an explicit end/commit command. Because it is a single block the queue
// can only resume it from the start, so it's one "stripe" covering the image.
export const APP_LEADING_ZEROS = 1024;
export const buildAppEnd = () => hex('10fffe45');
export function buildAppJobPlan(raster, rowBytes, height, opts = {}) {
  const { concentration = 1, feedDots = 96 } = opts;
  const h = Math.max(1, Math.min(0xffff, height | 0));
  const preamble = concat([buildConcentration(concentration), hex('10fffe01'), new Uint8Array(APP_LEADING_ZEROS)]);
  const postamble = concat([buildFeed(feedDots), buildAppEnd()]);
  const encode = (fromRow, rowCount) => {
    const n = Math.max(1, Math.min(rowCount, h - fromRow));
    const len = n * rowBytes;
    let rows = raster.subarray(fromRow * rowBytes, fromRow * rowBytes + len);
    if (rows.length < len) { const padded = new Uint8Array(len); padded.set(rows); rows = padded; }
    return concat([hex('1d763000'), Uint8Array.of(rowBytes & 0xff, (rowBytes >> 8) & 0xff, n & 0xff, (n >> 8) & 0xff), rows]);
  };
  const plan = {
    type: 'peripage',
    framing: 'app',
    preamble,
    postamble,
    raster,
    rowBytes,
    height: h,
    stripeRows: h,
    headerLength: 8,
    probe: buildQuery('battery'),
    encodeStripe(fromRow, rowCount = h) { return encode(fromRow, rowCount); },
    stripes() { return [{ fromRow: 0, rowCount: h }]; },
    toBytes() { return concat([preamble, encode(0, h), postamble]); },
  };
  return plan;
}

// ---------------------------------------------------------------------------
// Printer-type registry. Each entry bundles everything that differs between
// supported printers: which models/widths it has, how to find it over BLE, the
// job encoder, and which diagnostic queries it understands. Adding a printer is
// a matter of adding an entry here — the app, transport and render pipeline stay
// generic. `services` are advertised-service UUIDs used as an extra BLE filter
// (16-bit ints are fine); leave empty to match by name only.
export const PRINTER_TYPES = {
  peripage: {
    label: 'PeriPage',
    models: ['A6', 'A6+', 'A40', 'A40+'],
    modelLabels: {
      A6: 'A6 — 384px (58mm)',
      'A6+': 'A6+ — 576px',
      A40: 'A40 — 1728px (80mm)',
      'A40+': 'A40+ — 1848px',
    },
    namePrefixes: ['PeriPage', 'PERIPAGE', 'Peripage', 'PeriPager'],
    services: [],            // matched by name (preserves existing behaviour)
    concentration: true,     // supports the 10ff10 darkness command
    queries: true,           // supports the 10ff… info/battery queries
    powerTimeout: true,      // supports buildPowerTimeout()
    maxStripeRows: 0xff,
    keepAliveQuery: hex(QUERIES.battery), // idle liveness probe (reply = battery)
    buildJob: buildPrintJob,
    buildPlan: (raster, rowBytes, height, opts) => buildJobPlan('peripage', raster, rowBytes, height, opts),
  },
  phomemoT02: {
    label: 'Phomemo T02',
    models: ['T02'],
    modelLabels: { T02: 'T02 — 384px (53mm)' },
    namePrefixes: ['T02', 'Phomemo', 'PHOMEMO'],
    services: [0xff00],      // also surface it by its advertised print service
    concentration: false,
    queries: false,
    powerTimeout: false,
    maxStripeRows: 0x100,
    keepAliveQuery: null,    // no known query → liveness = GATT state only
    buildJob: buildPhomemoJob,
    buildPlan: (raster, rowBytes, height, opts) => buildJobPlan('phomemoT02', raster, rowBytes, height, opts),
  },
};
