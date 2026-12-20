// PeriPrint app entry: boot the engine adapter, build the screens, route.
import { h, icon, $ } from './ui/dom.js';
import { settings } from './ui/settings.js';
import { log } from './ui/diagnostics.js';
import { initViewport } from './ui/viewport.js';
import { createEngine } from './ui/engine.js';
import { Controller } from './ui/controller.js';
import { createStage } from './ui/stage.js';
import { createSetup } from './ui/setup.js';
import { createIntegrations } from './ui/integrations.js';
import { platformLine } from './ui/platform.js';
import { createChecklist } from './ui/checklist.js';
import { runOnboarding, handlePairingLink } from './ui/onboarding.js';
import { initServiceWorker } from './ui/update.js';
import { initFonts, preloadFont, warmFont } from './ui/fonts.js';
import { loadGlyphs, bindHandwriting } from './ui/handwriting.js';

const TABS = [
  { key: 'stage', label: 'Stage', icon: 'stage' },
  { key: 'check', label: 'Check', icon: 'checklist' },
  { key: 'apps', label: 'Routines', icon: 'plug' },
  { key: 'setup', label: 'Setup', icon: 'gear' },
];

function applyTheme() {
  document.documentElement.dataset.dim = String(!!settings.get('dim'));
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = settings.get('dim') ? '#000000' : '#15110e';
}

async function boot() {
  applyTheme();
  settings.on('dim', applyTheme);
  initViewport();
  log('app', `platform ${platformLine()}`);
  log('app', `started${settings.get('_migratedFromV1') ? ' (settings migrated from v1)' : ''}`);

  const app = $('#app');
  let engine;
  try {
    engine = await createEngine({ settings });
  } catch (e) {
    app.replaceChildren(h('div.fatal', h('h1', 'PeriPrint couldn’t start'), h('p', e.message), h('button.btn', { type: 'button', on: { click: () => location.reload() } }, 'Reload')));
    throw e;
  }
  if (engine.mock) document.documentElement.dataset.mock = engine.mock;
  initFonts(engine.render);
  preloadFont(settings.get('font'));
  preloadFont('gveret'); // Hebrew fallback: must be ready whenever Hebrew is typed, whatever font is chosen
  warmFont(engine.render, settings.get('font'));
  settings.on('font', (k, v) => warmFont(engine.render, v));
  bindHandwriting(engine.handwriting);
  try { await loadGlyphs(engine.store); } catch (e) { log('app', `handwriting not loaded: ${e.message}`, 'warn'); }

  const ctl = new Controller(engine);
  window.__peri = { ctl, engine, settings }; // handy in DevTools

  const screens = {};
  const goto = (key, section) => {
    for (const [k, s] of Object.entries(screens)) s.el.hidden = k !== key;
    stage.sendbar.hidden = key !== 'stage';
    for (const b of tabbar.querySelectorAll('.tab')) {
      const on = b.dataset.tab === key;
      b.classList.toggle('is-on', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    }
    document.body.dataset.screen = key;
    if (key === 'setup' && section) screens.setup.open(section);
    if (key === 'check') screens.check.refresh();
    if (key === 'apps') screens.apps.refresh();
  };

  const stage = createStage(ctl, { goto });
  screens.stage = stage;
  screens.check = createChecklist(ctl, { goto });
  screens.setup = createSetup(ctl);
  screens.apps = createIntegrations(ctl, {
    goto,
    onArmedChange: (on) => { document.documentElement.dataset.goArmed = String(on); },
  });
  stage.mountSolo(screens.apps.quick);

  const tabbar = h('nav.tabbar', { 'aria-label': 'Screens' },
    TABS.map((t) => h('button.tab', { type: 'button', dataset: { tab: t.key }, on: { click: () => goto(t.key) } },
      icon(t.icon), h('span.tab__label', t.label))));

  app.replaceChildren(
    h('div.screens', stage.el, screens.check.el, screens.apps.el, screens.setup.el),
    stage.sendbar,
    tabbar,
  );
  goto('stage');

  await ctl.start();

  if (!settings.get('role')) {
    runOnboarding(ctl, { done: () => { goto('stage'); stage.refresh(); } });
  }
  handlePairingLink(ctl);
  window.addEventListener('hashchange', () => handlePairingLink(ctl));

  initServiceWorker();
}

boot().catch((e) => console.error(e));
