// Setup: everything that isn't needed mid-show, in clear sections.
import { h, icon, toast, copyText, clear } from './dom.js';
import { settings, SPEED_PRESETS } from './settings.js';
import { field, seg, toggle, range, number, select, section } from './fields.js';
import { diag, fmtTime } from './diagnostics.js';
import { buzz, PATTERNS, hapticsSupported } from './haptics.js';
import { modelSpec } from './compose.js';
import { fontCatalog, fontById, preloadFont, strokeFor, fontSupportsHebrew } from './fonts.js';
import { glyphSet, onGlyphs, setSize } from './handwriting.js';
import { qrSvg } from './qr.js';
import { openCalibration, openProportionCalibration } from './calibration.js';
import { openHandwriting } from './hwRecorder.js';
import { isIOS, isBluefy, bluefyHelp, BLUEFY_TIPS } from './platform.js';

export function createSetup(ctl) {
  const engine = ctl.engine;
  const P = engine.protocol;
  const isRemote = () => settings.get('role') === 'remote';
  const type = () => P.PRINTER_TYPES[settings.get('printerType')] || P.PRINTER_TYPES.peripage;

  // ───────── This phone ─────────
  const roleNote = h('p.field__hint');
  const paintRoleNote = () => {
    roleNote.textContent = isRemote()
      ? 'Types predictions and sends them to the printer phone over the internet. Works on iPhone.'
      : engine.bluetoothSupported
        ? 'Connects to the printer over Bluetooth. You can also type here directly.'
        : isIOS ? 'This browser can’t use Bluetooth, so it can’t talk to the printer. Use the steps below, or make this phone a Remote.'
        : 'This browser has no Web Bluetooth, so it can’t talk to the printer. Choose Remote, or use Chrome or Edge.';
    roleNote.classList.toggle('field__hint--warn', !isRemote() && !engine.bluetoothSupported);
  };
  settings.on('role', paintRoleNote);
  paintRoleNote();
  const hapticTry = h('div.chips',
    [['sent', 'Sent'], ['printed', 'Printed'], ['lost', 'Link lost'], ['back', 'Link back']].map(([k, l]) =>
      h('button.chip', { type: 'button', on: { click: () => buzz(k) } }, l)));
  const phone = section('phone', 'This phone', () => (isRemote() ? 'Remote' : 'Printer phone'), [
    field('Role', seg('role', [{ value: 'printer', label: 'Printer phone' }, { value: 'remote', label: 'Remote' }], { label: 'Role' })),
    roleNote,
    field('Main menu', seg('mainMenu', [{ value: 'helper', label: 'Helper' }, { value: 'solo', label: 'Solo' }], { label: 'Main menu' }), 'What the first tab shows. Helper: type or draw a prediction and send it. Solo: the printer bar plus one big button per routine (Notes, Pocket Writing, Goo).'),
    isIOS && !engine.bluetoothSupported ? bluefyHelp() : null,
    toggle('haptics', 'Vibrate on events', hapticsSupported() ? 'Feel it in your pocket: one tick when sent, two taps when printed, two long buzzes when the link drops, three ticks when it’s back.' : 'This device can’t vibrate from the browser.'),
    hapticsSupported() ? field('Try the patterns', hapticTry) : null,
    toggle('dim', 'Dim mode', 'Drops the screen to a deep red-on-black so a lit phone doesn’t give you away.'),
    toggle('clearAfterSend', 'Clear the input after sending', 'The queue keeps every print, so you can still reprint.'),
    field('Warn when printer battery is below', range('batteryMin', { min: 5, max: 80, step: 5, fmt: (v) => `${v}%` })),
  ], { open: !settings.get('role') });

  // ───────── Printer ─────────
  const pStatus = h('div.pstatus');
  const pButtons = h('div.btn-row');
  const infoOut = h('pre.info', { hidden: true });
  const modelOpts = () => [
    { value: 'auto', label: settings.get('detectedModel') ? `Auto (detected ${settings.get('detectedModel')})` : 'Auto (detect on connect)' },
    ...type().models.map((m) => ({ value: m, label: type().modelLabels?.[m] || m })),
  ];
  const modelSel = h('select.select', { id: 'f-model', name: 'model' });
  const fillModel = () => {
    modelSel.replaceChildren(...modelOpts().map((o) => h('option', { value: o.value }, o.label)));
    modelSel.value = settings.get('modelAuto') ? 'auto' : settings.get('model');
  };
  modelSel.addEventListener('change', () => {
    if (modelSel.value === 'auto') settings.patch({ modelAuto: true, ...(settings.get('detectedModel') ? { model: settings.get('detectedModel') } : {}) });
    else ctl.setModel(modelSel.value);
  });
  settings.on(['model', 'modelAuto', 'detectedModel', 'printerType'], fillModel);
  fillModel();
  const detectedLine = h('p.field__hint');
  const paintDetected = () => {
    const m = settings.get('detectedModel');
    const fw = settings.get('firmware');
    const dpi = fw && P.parseFirmware ? P.parseFirmware(fw)?.dpi : null;
    const using = `${type().label} ${settings.get('model')}`;
    detectedLine.textContent = m
      ? `Detected ${type().label} ${m}${dpi ? ` · ${dpi} dpi` : ''}${fw ? ` (firmware ${fw})` : ''}.${settings.get('modelAuto') ? '' : ` Using ${using} (set by hand).`}`
      : `Using ${using}. Connect the printer to detect it.`;
  };
  settings.on(['model', 'modelAuto', 'detectedModel', 'firmware', 'printerType'], paintDetected);
  paintDetected();
  const concField = field('Darkness', seg('concentration', [{ value: 0, label: 'Light' }, { value: 1, label: 'Medium' }, { value: 2, label: 'Dark' }], { label: 'Darkness' }));
  const powerField = field('Printer auto power-off',
    select('powerOffMinutes', [
      { value: 0, label: 'Leave as the printer has it' }, { value: 30, label: 'After 30 minutes' },
      { value: 120, label: 'After 2 hours' }, { value: 480, label: 'After 8 hours' }, { value: 65520, label: 'Practically never' },
    ], { parse: Number }),
    'Applied each time the printer connects. Longer means it won’t switch itself off mid-show.');
  const paintPrinter = () => {
    const p = ctl.printer;
    const words = { connected: 'Connected', connecting: 'Connecting…', reconnecting: 'Reconnecting…', idle: p.known ? 'Not connected' : 'No printer chosen', unsupported: 'Bluetooth unavailable' };
    pStatus.dataset.tone = p.state === 'connected' ? 'ok' : p.state === 'reconnecting' || p.state === 'connecting' ? 'hold' : 'off';
    pStatus.replaceChildren(
      h('span.lamp', { 'aria-hidden': 'true' }),
      h('span.pstatus__text', h('strong', words[p.state] || p.state), h('span', p.name ? ` ${p.name}` : '')),
      ...(p.battery != null && p.state === 'connected' ? [h('span.pstatus__batt', `${p.battery}%`)] : []));
    clear(pButtons);
    if (p.state === 'connected' || p.state === 'reconnecting' || p.state === 'connecting') {
      pButtons.append(h('button.btn', { type: 'button', on: { click: () => ctl.disconnectPrinter() } }, 'Disconnect'));
    } else {
      pButtons.append(h('button.btn.btn--primary', { type: 'button', disabled: !engine.bluetoothSupported, on: { click: () => connect() } }, p.known ? 'Reconnect' : 'Connect printer'));
    }
    if (p.known) pButtons.append(h('button.btn.btn--quiet', { type: 'button', on: { click: () => ctl.forgetPrinter() } }, 'Forget printer'));
    concField.hidden = !type().concentration;
    powerField.hidden = !type().powerTimeout;
    detectBtn.disabled = p.state !== 'connected' || !type().queries;
  };
  async function connect(acceptAll = false) {
    try { await ctl.connectPrinter({ acceptAll }); } catch (e) { toast(`Couldn't connect: ${e.message}`, 'err'); }
  }
  const detectBtn = h('button.btn', { type: 'button', on: { click: async () => {
    infoOut.hidden = false;
    infoOut.textContent = 'Asking the printer…';
    const info = await ctl.detectInfo();
    infoOut.textContent = Object.entries(info).map(([k, v]) => `${k.padEnd(16)} ${v}`).join('\n');
  } } }, 'Detect printer info');
  const testBtn = h('button.btn', { type: 'button', on: { click: async () => { await ctl.printTest(); toast(ctl.printer.state === 'connected' ? 'Test page sent' : 'Test page held until the printer connects'); } } }, 'Print test page');
  settings.on('printerType', () => paintPrinter());
  const printer = section('printer', 'Printer', () => {
    const p = ctl.printer;
    return `${type().label} ${settings.get('model')}, ${p.state === 'connected' ? 'connected' : 'not connected'}`;
  }, [
    pStatus, pButtons,
    isBluefy ? h('div.field', h('span.field__label', 'On iPhone (Bluefy)'), h('ul.bluefy__tips', BLUEFY_TIPS.map((t) => h('li', t)))) : null,
    field('Printer type', select('printerType', Object.entries(P.PRINTER_TYPES).map(([k, t]) => ({ value: k, label: t.label })), {
      onSet: () => { if (ctl.printer.known) ctl.forgetPrinter(); },
    }), 'Sets how the printer is found and how print data is encoded. Changing it forgets the current printer.'),
    field('Model', modelSel, 'Sets the print width and resolution. Auto follows what the printer reports.'),
    detectedLine,
    concField,
    // iPhone has its own connection settings (see the iPhone section below).
    isBluefy ? null : field('Print speed', select('speedPreset', [
      { value: 'reliable', label: 'Reliable (slowest, most compatible)' },
      { value: 'balanced', label: 'Balanced (recommended)' },
      { value: 'fast', label: 'Fast (auto-adjusts if the printer can’t keep up)' },
      { value: 'custom', label: 'Custom (see Advanced)' },
    ]), 'If a print comes out blank or partial, or the printer disconnects, pick a slower setting.'),
    powerField,
    h('div.btn-row', detectBtn, testBtn),
    infoOut,
  ]);

  // ───────── Paper & layout ─────────
  const tearOut = h('span.tear__val');
  const paintTear = () => { tearOut.textContent = `${settings.get('tearGapMm')} mm${settings.get('tearGapCalibrated') ? '' : ' (estimate)'}`; };
  settings.on(['tearGapMm', 'tearGapCalibrated'], paintTear);
  paintTear();
  const dynField = field('Shortest slip', range('pageMm', { min: 0, max: 60, step: 1, fmt: (v) => (v ? `${v} mm` : 'Off') }), 'Pads very short prints so a slip is never tiny.');
  const fixField = field('Slip length', number('fixedCm', { min: 2, max: 50, step: 0.5, unit: 'cm' }), 'Every slip is exactly this long with the prediction centred, e.g. for pre-cut paper.');
  const paintLen = () => { dynField.hidden = !settings.get('dynamicLength'); fixField.hidden = settings.get('dynamicLength'); };
  settings.on('dynamicLength', paintLen);
  paintLen();
  const propOut = h('span.tear__val');
  const paintProp = () => {
    const spec = modelSpec(engine, settings.all());
    const rs = settings.get('rowScale');
    propOut.textContent = rs ? `Calibrated (${+spec.rowScale.toFixed(3)} rows/px)` : `Model default (${+spec.rowScale.toFixed(3)} rows/px)`;
  };
  settings.on(['rowScale', 'model'], paintProp);
  paintProp();
  const paper = section('paper', 'Paper & layout', () => `${settings.get('orientation') === 'upright' ? 'Upright' : 'Big sideways'}, ${settings.get('dynamicLength') ? 'fits the text' : `${settings.get('fixedCm')} cm slips`}`, [
    field('Orientation', seg('orientation', [{ value: 'fill', label: 'Big sideways' }, { value: 'upright', label: 'Upright' }], { label: 'Orientation' }),
      'Big sideways turns the prediction a quarter turn so it fills the paper. Upright reads straight off the strip but is smaller.'),
    field('Length', seg('dynamicLength', [{ value: true, label: 'Fit the text' }, { value: false, label: 'Fixed length' }], { label: 'Length' })),
    dynField, fixField,
    field('Blank margin at each end', range('marginMm', { min: 0, max: 30, step: 1, fmt: (v) => `${v} mm` }),
      'For fit-the-text slips. The start can never be shorter than the tear gap: that paper is already blank when you tear.'),
    field('Margin on fixed-length slips', range('padPct', { min: 0, max: 30, step: 1, fmt: (v) => `${v}%` })),
    field('Extra paper feed', range('feedMm', { min: 0, max: 40, step: 1, fmt: (v) => (v ? `${v} mm` : 'None') }), 'Normally zero: the feed is worked out from the tear gap so the slip comes out centred.'),
    h('div.field.tear',
      h('div.tear__row', h('span.field__label', 'Tear gap'), tearOut),
      h('p.field__hint', 'The distance from the print head to the tear edge. Calibrate once per printer so every slip tears off centred.'),
      h('button.btn', { type: 'button', on: { click: () => openCalibration(ctl) } }, 'Calibrate tear gap')),
    h('div.field.tear',
      h('div.tear__row', h('span.field__label', 'Print proportions'), propOut),
      h('p.field__hint', 'Makes circles print round and the slip come out the length the preview shows. Some printers advance the paper in taller steps than the dots are wide.'),
      h('button.btn', { type: 'button', on: { click: () => openProportionCalibration(ctl) } }, 'Calibrate proportions')),
  ]);

  // ───────── Look ─────────
  const fontGrid = h('div.font-grid', { role: 'radiogroup', 'aria-label': 'Font' });
  const sizeTip = h('div.size-tip', { hidden: true });
  const paintFonts = () => {
    const active = fontById(settings.get('font')).key;
    fontGrid.replaceChildren(...fontCatalog().map((f) => h('button.font-opt', {
      type: 'button', role: 'radio', 'aria-checked': String(f.key === active), 'aria-label': f.label,
      on: { click: () => { preloadFont(f.key); settings.patch({ font: f.key, strokePct: null }); } }, // new font = its own pen default
    }, h('span.font-opt__sample', { style: { fontFamily: f.family, fontWeight: f.weight } }, fontSupportsHebrew(f) && !f.scripts.some((x) => /^lat/i.test(x)) ? 'אהבה 7' : '7 ♥ LOVE'),
      h('span.font-opt__name', f.label, fontSupportsHebrew(f) ? [' ', h('span.he-badge', { lang: 'he', dir: 'rtl', title: 'Has Hebrew letters' }, 'עברית')] : null))));
    // Each face has a size that suits it; offer it rather than forcing it.
    const rec = fontById(settings.get('font')).recommendedSizePct;
    sizeTip.hidden = !rec || rec === settings.get('sizePct');
    if (!sizeTip.hidden) {
      sizeTip.replaceChildren(h('span', `This font looks best around ${rec}%.`),
        h('button.btn.btn--sm', { type: 'button', on: { click: () => settings.set('sizePct', rec) } }, `Use ${rec}%`));
    }
  };
  settings.on(['font', 'sizePct'], paintFonts);
  paintFonts();
  // Pen thickness: settings.strokePct (50–140, 100 = natural); null = the
  // font's defaultStrokePct, so the slider shows the effective value.
  let strokeReset, strokeHint;
  const strokeIn = h('input.range', { type: 'range', id: 'f-strokePct', name: 'strokePct', min: 50, max: 140, step: 5 });
  const strokeOut = h('output.range__val', { for: 'f-strokePct' });
  const paintStroke = () => {
    const v = strokeFor(settings.all());
    if (document.activeElement !== strokeIn) strokeIn.value = v;
    strokeOut.textContent = `${v}%`;
    strokeReset.hidden = settings.get('strokePct') == null;
    strokeHint.textContent = settings.get('strokePct') == null ? 'Using this font’s natural pen.' : 'Set by hand.';
    strokeIn.style.setProperty('--fill', `${((v - 50) / 90) * 100}%`);
  };
  strokeIn.addEventListener('input', () => settings.set('strokePct', Number(strokeIn.value)));
  settings.on(['strokePct', 'font'], paintStroke);
  strokeHint = h('span');
  strokeReset = h('button.link-btn', { type: 'button', on: { click: () => settings.set('strokePct', null) } }, 'Use font default');
  const scatterFmt = (v) => (v === 0 ? 'Off' : v <= 30 ? 'Light' : v <= 60 ? 'Natural' : 'Messy');
  const strokeSlider = h('div', h('div.range-wrap', strokeIn, strokeOut), h('p.field__hint', strokeHint, ' ', strokeReset));
  paintStroke();
  const hwNote = h('p.field__hint');
  const paintHwNote = () => {
    const n = setSize(glyphSet());
    hwNote.textContent = n ? `Your handwriting: ${n} characters recorded. Switch between Mine and Font on the Stage.` : 'Record your own digits and capitals so the slip is in your hand.';
  };
  onGlyphs(paintHwNote);
  paintHwNote();
  // Effects only apply to the clean Print style.
  const fxBox = h('div.fx-box',
    toggle('faint', 'Faded ink', 'Looks written a while ago, not freshly printed.'),
    field('Fade amount', range('faintPct', { min: 0, max: 100, fmt: (v) => `${v}%`, disabledWhen: () => !settings.get('faint') })),
    toggle('jitter', 'Ink wobble', 'A slight extra waver in the strokes.'),
    field('Wobble amount', range('jitterPct', { min: 0, max: 100, fmt: (v) => `${v}%`, disabledWhen: () => !settings.get('jitter') })));
  function paintFx() { fxBox.hidden = settings.get('style') !== 'print'; }
  const look = section('look', 'Look', () => {
    const fx = [settings.get('faint') && 'faded', settings.get('jitter') && 'wobble'].filter(Boolean);
    const style = settings.get('style') === 'print' ? 'Print' : 'Sharpie';
    const fxOn = settings.get('style') === 'print';
    return `${style}, ${fontById(settings.get('font')).label}, ${settings.get('sizePct')}%${fxOn && fx.length ? `, ${fx.join(' and ')}` : ''}`;
  }, [
    field('Style', seg('style', [{ value: 'sharpie', label: 'Sharpie' }, { value: 'print', label: 'Print' }], { label: 'Style' }),
      'Sharpie looks hand-written with a felt-tip: every letter slightly different. Print is clean type.'),
    field('Size', range('sizePct', { min: 20, max: 92, step: 1, fmt: (v) => `${v}%` }), 'How much of the paper width the writing fills.'),
    field('Pen thickness', strokeSlider),
    field('Alignment scatter', range('scatter', { min: 0, max: 100, step: 5, fmt: scatterFmt }), 'Letters sit slightly off-line, like a hand-written note.'),
    field('Tilt', range('tiltDeg', { min: 0, max: 8, step: 0.5, fmt: (v) => (Number(v) > 0 ? `${v}°` : 'Off') }), 'The whole line sits at a slight angle (up or down, varies per slip).'),
    field('Font', fontGrid),
    sizeTip,
    h('div.field', h('span.field__label', 'My handwriting'), hwNote,
      h('button.btn', { type: 'button', on: { click: () => openHandwriting(ctl) } }, glyphSet() ? 'Edit my handwriting' : 'Record my handwriting')),
    fxBox,
  ]);
  settings.on('style', paintFx);
  paintFx();

  // ───────── My handwriting ─────────
  const hwSummary = () => { const n = setSize(glyphSet()); return n ? `${n} characters` : 'Not recorded'; };
  const hwBody = h('div');
  const paintHwSect = () => {
    const n = setSize(glyphSet());
    hwBody.replaceChildren(
      h('p.field__hint', n
        ? `${n} characters recorded. On the Stage, Handwriting: Mine writes the prediction in your hand; any character you haven’t recorded prints in the font.`
        : 'Write each digit or capital three times on a lined pad. PeriPrint mixes the samples so repeated letters never look stamped.'),
      h('div.btn-row', h('button.btn.btn--primary', { type: 'button', on: { click: () => openHandwriting(ctl) } }, n ? 'Open recorder' : 'Record my handwriting')));
  };
  onGlyphs(() => { paintHwSect(); hwSect.repaint(); look.repaint(); });
  paintHwSect();
  const hwSect = section('handwriting', 'My handwriting', hwSummary, [hwBody]);

  // ───────── Relay ─────────
  const relayBody = h('div.relay');
  const paintRelay = () => {
    clear(relayBody);
    const r = ctl.relay;
    const room = settings.get('relayRoom');
    if (!engine.relay) {
      relayBody.append(h('p.field__hint.field__hint--warn', 'The relay module isn’t available in this build.'));
      return;
    }
    const st = h('div.pstatus', { dataset: { tone: r.state === 'online' ? 'ok' : r.state === 'connecting' ? 'hold' : 'off' } },
      h('span.lamp', { 'aria-hidden': 'true' }),
      h('span.pstatus__text', h('strong', !room ? 'Not paired' : r.state === 'online' ? 'Relay online' : r.state === 'connecting' ? 'Linking…' : 'Relay offline'),
        h('span', room ? (isRemote() ? (r.peers?.printer ? ', printer phone online' : ', printer phone offline') : (r.peers?.sender ? ', remote connected' : ', no remote yet')) : '')));
    relayBody.append(st);
    if (r.error) relayBody.append(h('p.field__hint.field__hint--warn', `Last error: ${r.error}`));
    if (!isRemote()) {
      if (!room) {
        relayBody.append(
          h('p.field__hint', 'Let a second phone (Android or iPhone) send predictions to this one. This phone prints them with its own settings.'),
          h('div.btn-row', h('button.btn.btn--primary', { type: 'button', on: { click: () => ctl.createPairing() } }, 'Create pairing code')));
      } else {
        const link = ctl.pairingLink();
        const svg = link ? qrSvg(link) : '';
        relayBody.append(
          h('p.field__hint', 'On the remote phone, scan this with the camera, or open the link.'),
          svg ? h('div.qr', { html: svg, role: 'img', 'aria-label': 'Pairing QR code' }) : null,
          h('div.linkbox', h('code', link)),
          h('div.btn-row',
            h('button.btn', { type: 'button', on: { click: async () => toast((await copyText(link)) ? 'Link copied' : 'Couldn’t copy') } }, icon('copy'), h('span', 'Copy link')),
            navigator.share ? h('button.btn', { type: 'button', on: { click: () => navigator.share({ title: 'PeriPrint pairing', url: link }).catch(() => {}) } }, icon('share'), h('span', 'Share')) : null),
          h('div.btn-row',
            h('button.btn.btn--quiet', { type: 'button', on: { click: () => { if (confirm('Make a new code? The current remote will need to pair again.')) ctl.createPairing(); } } }, 'New code'),
            h('button.btn.btn--quiet', { type: 'button', on: { click: () => unpair() } }, 'Unpair')));
      }
    } else {
      const inp = h('input.text-field', { type: 'url', name: 'pairing', placeholder: 'Paste the pairing link', 'aria-label': 'Pairing link', autocomplete: 'off' });
      relayBody.append(
        h('p.field__hint', room
          ? 'Paired. Predictions you send go to the printer phone.'
          : 'On the printer phone open Setup › Relay › Create pairing code, then scan the QR with this phone’s camera, or paste the link here.'),
        h('div.paste', inp, h('button.btn.btn--primary', { type: 'button', on: { click: () => {
          const p = ctl.parsePairing(inp.value);
          if (!p) { toast('That isn’t a pairing link', 'err'); return; }
          const same = p.room === settings.get('relayRoom') && p.secret === settings.get('relaySecret');
          settings.patch({ relayRoom: p.room, relaySecret: p.secret });
          if (same) ctl.relayJoin(); // unchanged settings fire no event; re-pair = reconnect
          toast('Paired');
        } } }, room ? 'Re-pair' : 'Pair')),
        room ? h('div.btn-row', h('button.btn.btn--quiet', { type: 'button', on: { click: () => unpair() } }, 'Unpair')) : null);
    }
  };
  function unpair() {
    settings.patch({ relayRoom: '', relaySecret: '' });
    ctl.relayLeave();
  }
  const relayUrl = h('input.text-field', { type: 'url', placeholder: location.origin, 'aria-label': 'Relay server' });
  relayUrl.value = settings.get('relayUrl');
  relayUrl.addEventListener('change', () => { settings.set('relayUrl', relayUrl.value.trim()); });
  const relay = section('relay', 'Relay', () => {
    if (!settings.get('relayRoom')) return 'Not paired';
    return ctl.relay.state === 'online' ? 'Online' : ctl.relay.state === 'connecting' ? 'Linking' : 'Offline';
  }, [relayBody, field('Relay server', relayUrl, 'Leave empty to use this site.')]);

  // ───────── Reliability ─────────
  const kaStatus = h('p.field__hint');
  const paintKa = () => {
    const st = ctl.keepAwakeStatus();
    kaStatus.textContent = settings.get('keepAwake')
      ? `Screen lock: ${st.wakeLock ? 'held' : 'not held right now (it’s released whenever the app is hidden and taken back when you return)'}. Tab-freeze protection: ${st.webLock ? 'on' : 'unavailable'}.`
      : 'Off: the phone may sleep and drop the printer link between tricks.';
  };
  const recoveryHints = {
    restartStripe: 'Re-sends the strip that was printing when the link dropped. Tested on a PeriPage A6+: no visible seam.',
    fill: 'Continues from the exact byte. Not recommended on PeriPage: bytes in flight are lost, leaving a ~5 mm gap.',
    restartJob: 'Pushes the partial slip out and prints the whole thing again. Slowest, but the slip you tear off is always complete.',
    probe: 'Asks the printer whether it is mid-strip after a reconnect and picks the right recovery. Experimental.',
  };
  const recHint = h('p.field__hint');
  settings.on('recovery', () => { recHint.textContent = recoveryHints[settings.get('recovery')]; });
  recHint.textContent = recoveryHints[settings.get('recovery')];
  const reliability = section('reliability', 'Reliability', () => `${settings.get('keepAwake') ? 'Stays awake' : 'May sleep'}, ${({ restartStripe: 'restart strip', fill: 'seamless', restartJob: 'restart slip', probe: 'auto-detect' })[settings.get('recovery')] || ''}`, [
    field('If the link drops mid-print', h('div', select('recovery', [
      { value: 'restartStripe', label: 'Restart the strip (recommended)' },
      { value: 'fill', label: 'Continue from the exact byte (not recommended)' },
      { value: 'restartJob', label: 'Restart the whole slip' },
      { value: 'probe', label: 'Auto-detect (experimental)' },
    ]), recHint)),
    field('If the printer restarts mid-print', select('onReboot', [
      { value: 'reprint', label: 'Push out the partial slip and print a fresh one (recommended)' },
      { value: 'resume', label: 'Resume on the same slip (ink may overlap)' },
    ]), 'A restart (power off/on, flat battery) lets the paper slip back, so resuming overprints. Detected when the printer was unreachable for more than a few seconds.'),
    field('Rows per strip', number('stripeRows', { min: 8, max: 255, step: 1, unit: 'rows' }), 'Smaller strips resume more precisely; larger strips print slightly faster.'),
    toggle('keepAwake', 'Keep the screen awake', 'Stops the phone sleeping while PeriPrint is open, which is what usually drops Bluetooth.'),
    kaStatus,
    ctl.memoryOnly || engine.caps.store === 'memory' || engine.caps.queue === 'fallback'
      ? h('p.field__hint.field__hint--warn', `This browser isn’t saving the print queue${engine.caps.storeReason ? ` (${engine.caps.storeReason})` : ''}, so jobs waiting to print won’t survive a reload.`) : null,
    toggle('silentAudio', 'Background audio keep-alive', 'Plays an inaudible loop so Android is less likely to freeze PeriPrint when the screen is off. Not a guarantee, uses some battery, and shows a media-player notification on Android.'),
  ]);
  settings.on('keepAwake', () => setTimeout(paintKa, 400));
  document.addEventListener('visibilitychange', () => setTimeout(paintKa, 400));

  // ───────── Advanced ─────────
  const custom = (k, v) => {
    if (settings.get('speedPreset') !== 'custom') {
      const p = SPEED_PRESETS[settings.get('speedPreset')] || {};
      settings.patch({ withResponse: p.withResponse ?? settings.get('withResponse'), chunkSize: p.chunkSize ?? settings.get('chunkSize'), writeDelay: p.writeDelay ?? settings.get('writeDelay'), speedPreset: 'custom' });
    }
    settings.set(k, v);
  };
  const wm = h('select.select', { 'aria-label': 'Write mode' },
    h('option', { value: 'true' }, 'With response (reliable)'),
    h('option', { value: 'false' }, 'Without response (faster, may drop data)'));
  const chunk = h('input.num-in', { type: 'number', min: 1, max: 512, step: 1, 'aria-label': 'Chunk size' });
  const delay = h('input.num-in', { type: 'number', min: 0, max: 200, step: 1, 'aria-label': 'Delay between chunks' });
  const paintAdv = () => {
    const p = SPEED_PRESETS[settings.get('speedPreset')];
    wm.value = String(p ? p.withResponse : settings.get('withResponse'));
    chunk.value = p ? p.chunkSize : settings.get('chunkSize');
    delay.value = p ? p.writeDelay : settings.get('writeDelay');
  };
  wm.addEventListener('change', () => custom('withResponse', wm.value === 'true'));
  chunk.addEventListener('change', () => custom('chunkSize', Math.max(1, Math.min(512, Number(chunk.value) || 20))));
  delay.addEventListener('change', () => custom('writeDelay', Math.max(0, Math.min(200, Number(delay.value) || 0))));
  settings.on(['speedPreset', 'withResponse', 'chunkSize', 'writeDelay'], paintAdv);
  paintAdv();
  const advanced = section('advanced', 'Advanced', () => (settings.get('speedPreset') === 'custom' ? 'Custom write settings' : 'Using the speed preset'), [
    h('p.field__hint', 'Changing any of these switches Print speed to Custom. Known-good: with response, 20 bytes, 10 ms.'),
    field('Write mode', wm),
    field('Chunk size', h('div.num-wrap', chunk, h('span.num-unit', 'bytes')), 'Keep at 20 or below unless a larger Bluetooth packet size works.'),
    field('Delay between chunks', h('div.num-wrap', delay, h('span.num-unit', 'ms'))),
    field('Recovery padding', number('fillSlackBytes', { min: 0, max: 4096, step: 16, unit: 'bytes' }),
      'Blank bytes sent after a strip closes so a half-delivered strip can’t swallow the next one. Default 480.'),
    field('Printer not in the list?', h('button.btn', { type: 'button', disabled: !engine.bluetoothSupported, on: { click: () => connect(true) } }, 'Scan all Bluetooth devices'),
      'Shows every nearby device so you can pick the printer by hand.'),
  ]);

  // ───────── iPhone connection (Bluefy only) ─────────
  // Separate settings from Android's, so nothing tried here changes Android.
  const runTest = (kind) => ctl.printerTest(kind).catch((e) => { toast(e.message); });
  const iphone = isBluefy ? section('iphone', 'iPhone connection', () => {
    const s = settings.all();
    return `${s.iosChunkSize} B, ${s.iosWriteDelay} ms, ${s.iosWithResponse ? 'acked' : 'unacked'}, ${s.iosChannel}, ${s.iosFormat}`;
  }, [
    h('p.field__hint', 'iPhone only. Android keeps its own proven settings. Change one thing at a time, then use the printer tests below.'),
    field('Write mode', select('iosWithResponse', [
      { value: 'false', label: 'Without response (official iOS app)' },
      { value: 'true', label: 'With response (each write confirmed)' },
    ], { parse: (v) => v === 'true' })),
    field('Chunk size', number('iosChunkSize', { min: 1, max: 512, step: 1, unit: 'bytes' }), 'This printer accepts at most 20 bytes per write on Android.'),
    field('Delay between chunks', number('iosWriteDelay', { min: 0, max: 200, step: 1, unit: 'ms' })),
    field('Pacing', select('iosPacing', [
      { value: 'deadline', label: 'Steady rate (official iOS app)' },
      { value: 'gap', label: 'Fixed gap after each write (Android)' },
    ])),
    field('Data channel', select('iosChannel', [
      { value: 'native', label: 'ff02 (official iOS app)' },
      { value: 'uart', label: 'UART 49535343…8841 (Android)' },
    ], { onSet: () => toast('Reconnect the printer to switch channel') }), 'Takes effect on the next connect.'),
    field('Print format', select('iosFormat', [
      { value: 'classic', label: 'Classic (works from Android)' },
      { value: 'app', label: 'Official app format (one block + end command)' },
    ]), 'Takes effect on the next print.'),
    field('Printer tests', h('div.btn-row',
      h('button.btn', { type: 'button', on: { click: () => runTest('feed') } }, 'Feed paper'),
      h('button.btn', { type: 'button', on: { click: () => runTest('line') } }, 'Black bar'),
      h('button.btn', { type: 'button', on: { click: () => runTest('lineApp') } }, 'Black bar (app format)')),
      'Tiny jobs sent straight to the printer. Feed paper = 3 bytes; a black bar is under 1 KB. The result goes to the log below.'),
  ]) : null;

  // ───────── Diagnostics ─────────
  const logBox = h('pre.log', { tabindex: 0, 'aria-label': 'Diagnostics log' });
  const paintLog = () => {
    const es = diag.entries().slice(-200);
    logBox.replaceChildren(...es.map((e) => h(`span.log__line.log__line--${e.level}`, `${fmtTime(e.t)}  ${e.area.padEnd(7)} ${e.msg}\n`)));
    logBox.scrollTop = logBox.scrollHeight;
  };
  diag.subscribe(() => { if (diagSect.open) paintLog(); diagSect.repaint(); });
  const capsLine = h('p.field__hint');
  const paintCaps = () => {
    const mtu = ctl.printer.maxChunk ?? engine.transport.maxChunk;
    capsLine.textContent = `Engine: ${Object.entries(engine.caps).map(([k, v]) => `${k} ${v === true ? 'yes' : v === false ? 'no' : v}`).join(', ')}. Link chunk limit: ${Number.isFinite(mtu) ? `${mtu} bytes` : 'none seen'}.`;
  };
  paintCaps();
  // Every setting except the relay pairing (per site, and secret), as JSON.
  const settingsText = () => {
    const { relayRoom, relaySecret, ...rest } = settings.all();
    void relayRoom; void relaySecret;
    return JSON.stringify(Object.fromEntries(Object.entries(rest).filter(([k]) => !k.startsWith('_'))), null, 1);
  };
  const diagSect = section('diag', 'Diagnostics', () => `${diag.entries().length} events`, [
    h('p.field__hint', 'Connection events, reconnects and every print, with times. Copy it after a show if anything felt off.'),
    logBox,
    h('div.btn-row',
      h('button.btn', { type: 'button', on: { click: async () => toast((await copyText(diag.text())) ? 'Log copied' : 'Couldn’t copy') } }, icon('copy'), h('span', 'Copy log')),
      h('button.btn', { type: 'button', on: { click: async () => toast((await copyText(settingsText())) ? 'Settings copied' : 'Couldn’t copy') } }, icon('copy'), h('span', 'Copy settings')),
      h('button.btn.btn--quiet', { type: 'button', on: { click: () => diag.clear() } }, 'Clear')),
    engine.mock ? h('div.btn-row', h('button.btn', { type: 'button', on: { click: () => window.__periMock?.drop() } }, icon('pulse'), h('span', 'Simulate link drop'))) : null,
    capsLine,
  ]);
  diagSect.addEventListener('toggle', () => { if (diagSect.open) paintLog(); });

  // Role-dependent visibility
  const printerOnly = [printer, paper, look, hwSect, reliability, iphone, advanced].filter(Boolean);
  const paintRole = () => { for (const s of printerOnly) s.hidden = isRemote(); };
  settings.on('role', () => { paintRole(); paintRelay(); });
  paintRole();

  ctl.addEventListener('change', (e) => {
    const w = e.detail.what;
    if (w === 'printer') { paintPrinter(); printer.repaint(); paintCaps(); }
    if (w === 'relay') { paintRelay(); relay.repaint(); }
    if (w === 'check') paintKa();
  });
  settings.on(['relayRoom'], paintRelay);
  paintPrinter();
  paintRelay();
  paintKa();

  const root = h('main.screen.setup#screen-setup', { 'aria-label': 'Setup', hidden: true },
    h('header.screen__head', h('h1.screen__title', 'Setup')),
    h('div.screen__scroll', phone, printer, paper, look, hwSect, relay, reliability, iphone, isBluefy ? null : advanced, diagSect,
      h('p.foot', engine.mock ? `Demo mode: simulated printer${engine.mock === 'flaky' ? ' with link drops' : ''}.` : isBluefy ? 'Running in Bluefy on iPhone. Needs an internet connection to open (Bluefy can’t install it for offline use).' : 'Works offline once installed. Needs Chrome or Edge on Android (or Bluefy on iPhone) to talk to the printer.')));

  return {
    el: root,
    open(sectionId) {
      const s = root.querySelector(`#sect-${sectionId}`);
      if (!s) return;
      s.hidden = false;
      s.open = true;
      requestAnimationFrame(() => s.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }));
    },
  };
}
