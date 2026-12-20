// Pocket-readable vibration patterns. Each pattern has a distinct rhythm so the
// performer can tell them apart without looking.
import { settings } from './settings.js';

export const PATTERNS = {
  sent: [35],                          // one short tick: job accepted
  printed: [60, 80, 60],               // two firm taps: on paper
  lost: [300, 120, 300],               // two long buzzes: link lost
  back: [25, 60, 25, 60, 25],          // three quick ticks: link restored
  failed: [500],                       // one long buzz: needs attention
  // Pocket Writing
  penStart: [150, 80, 30],             // long then short: writing started
  penLetter: [12],                     // tiny tick: letter taken
  penSpace: [12, 60, 12],              // two tiny ticks: space
  penUndo: [90],                       // one medium buzz: last letter removed
};

export function buzz(name) {
  if (!settings.get('haptics')) return;
  const p = PATTERNS[name];
  if (!p || typeof navigator.vibrate !== 'function') return;
  try { navigator.vibrate(p); } catch { /* not allowed before a user gesture */ }
}

export const hapticsSupported = () => typeof navigator.vibrate === 'function';
