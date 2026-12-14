// Keep the Send bar above the on-screen keyboard.
//
// The app shell is a fixed, full-height flex column whose height tracks the
// *visual* viewport (what's actually visible above the keyboard). The Send bar
// is the last flex child, so it always sits right on top of the keyboard, and
// the middle area scrolls. `interactive-widget=resizes-content` in the
// viewport meta does the same natively on Chrome Android; this covers iOS
// Safari / Bluefy and older Chromes, where the keyboard only overlays.
export function initViewport(root = document.documentElement) {
  const vv = window.visualViewport;
  let raf = 0, maxH = 0, lastW = window.innerWidth;
  const apply = () => {
    raf = 0;
    const h = vv ? vv.height : window.innerHeight;
    const top = vv ? vv.offsetTop : 0;
    root.style.setProperty('--app-h', `${Math.round(h)}px`);
    root.style.setProperty('--app-top', `${Math.round(top)}px`);
    // Keyboard heuristic: visible height much smaller than the layout height
    // while a text field is focused.
    const focused = document.activeElement?.matches?.('input, textarea, [contenteditable]');
    // (With resizes-content innerHeight shrinks too, so compare against the
    // tallest viewport seen at this width — rotation resets it.)
    if (window.innerWidth !== lastW) { lastW = window.innerWidth; maxH = 0; }
    if (!focused) maxH = Math.max(maxH, h);
    const kb = !!focused && h < Math.max(maxH, 1) * 0.8;
    document.body.classList.toggle('kb-open', kb);
    // iOS scrolls the whole page to reveal the focused field; undo that so
    // our own layout stays put.
    if (window.scrollY) window.scrollTo(0, 0);
  };
  const schedule = () => { if (!raf) raf = requestAnimationFrame(apply); };
  vv?.addEventListener('resize', schedule);
  vv?.addEventListener('scroll', schedule);
  window.addEventListener('resize', schedule);
  document.addEventListener('focusin', () => setTimeout(schedule, 50));
  document.addEventListener('focusout', () => setTimeout(schedule, 120));
  apply();
}
