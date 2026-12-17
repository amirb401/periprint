// Dev site (periprint-dev.*) starts from the performer's production settings
// (copied from prod's Setup → Diagnostics → Copy settings on 2026-12-17), so a
// test on dev prints like the real thing. Applied once per phone over whatever
// dev had saved (DEV_SEED_V marks it); change the values and bump DEV_SEED_V
// to re-apply. The relay pairing is never seeded (it's per site).
const DEV_SEED_V = 1;
export const DEV_SEED = Object.freeze({
  role: 'printer', printerType: 'peripage', model: 'A6+', modelAuto: true, detectedModel: 'A6+', firmware: 'V1.12_304dpi',
  concentration: 1, speedPreset: 'balanced', withResponse: false, chunkSize: 20, writeDelay: 8, powerOffMinutes: 65520,
  orientation: 'fill', dynamicLength: true, pageMm: 5.8, fixedCm: 11, padPct: 10, marginMm: 5, tiltDeg: 6.5, feedMm: 0,
  tearGapMm: 8, tearGapCalibrated: false, rowScale: null,
  style: 'sharpie', sizePct: 31, font: 'caveat', scatter: 50, strokePct: null, textWeight: -5,
  faint: false, faintPct: 25, jitter: false, jitterPct: 25, handwriting: 'font', hwCharset: 'digits', hwCustom: '', brush: 8,
  relayUrl: '', goId: '99999', goSource: 'last', goField: 'first-word',
  notesTheme: 'auto', notesDemo: 'Shopping: Milk, eggs, bread, tomatoes\nTo do: Call the garage\nBirthday ideas: Book, scarf, concert tickets',
  iosWithResponse: false, iosChunkSize: 20, iosWriteDelay: 10, iosPacing: 'deadline', iosChannel: 'native', iosFormat: 'classic',
  recovery: 'restartStripe', stripeRows: 48, onReboot: 'reprint', rebootAfterMs: 4000, fillSlackBytes: 480,
  keepAwake: true, silentAudio: false, haptics: true, dim: false, clearAfterSend: true, inputMode: 'text', batteryMin: 30,
});
export const isDevSite = (host = globalThis.location?.hostname || '') => /^periprint-dev\./.test(host);
// Pure: the settings a dev phone should end up with (exported for tests).
export function applyDevSeed(data, host) {
  if (!isDevSite(host) || (data._devSeedV || 0) >= DEV_SEED_V) return data;
  return { ...data, ...DEV_SEED, _devSeedV: DEV_SEED_V };
}
