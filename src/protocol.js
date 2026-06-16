// PeriPage protocol encoder.
//
// Byte sequences ported verbatim from bitrate16/peripage-python
// (GPLv3 — https://github.com/bitrate16/peripage-python). The printer speaks an
// ESC/POS-flavoured protocol; the same bytes that library sends over Bluetooth
// Classic SPP work 1:1 over the BLE "Transparent UART" characteristic.

// Per-model specs: bytes per row (row_width / 8) and pixel width.
export const MODELS = {
  A6:    { rowBytes: 48,  width: 384  },
  'A6+': { rowBytes: 72,  width: 576  },
  A40:   { rowBytes: 216, width: 1728 },
  'A40+':{ rowBytes: 231, width: 1848 },
};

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
