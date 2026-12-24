// Global settings: defaults, validation, and per-user effective limits.
import { readSettings, writeSettings } from './repo/settings.js';

export const DEFAULTS = {
  maxWatches: 1, maxArmMinutes: 30, armsPerHour: 30, peeksPerMinute: 6,
  pollMs: 1000, killSwitch: false, storeValues: true,
  eventRetentionDays: 90, valueRetentionDays: 30, firedHoldMinutes: 10, graceSeconds: 60,
};

export const USER_OVERRIDABLE = ['maxWatches', 'maxArmMinutes', 'armsPerHour', 'peeksPerMinute'];

const BOOLEAN_KEYS = ['killSwitch', 'storeValues'];
const POLL_FLOOR_MS = 1000;

// setTimeout treats delays above 2^31-1 ms as 1 ms, so timer-derived settings are capped.
const MAX_TIMER_MS = 2 ** 31 - 1;
const MAX_VALUE = {
  pollMs: MAX_TIMER_MS,
  graceSeconds: Math.floor(MAX_TIMER_MS / 1000),
  maxArmMinutes: Math.floor(MAX_TIMER_MS / 60000),
  firedHoldMinutes: Math.floor(MAX_TIMER_MS / 60000),
};

export function getSettings(db) {
  return { ...DEFAULTS, ...readSettings(db) };
}

function validate(patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return 'settings must be an object';
  for (const [k, v] of Object.entries(patch)) {
    if (!Object.hasOwn(DEFAULTS, k)) return `unknown setting: ${k}`;
    if (BOOLEAN_KEYS.includes(k)) {
      if (typeof v !== 'boolean') return `${k} must be true or false`;
    } else if (!Number.isInteger(v) || v < 1) {
      return `${k} must be a whole number of at least 1`;
    } else if (k === 'pollMs' && v < POLL_FLOOR_MS) {
      return `pollMs must be at least ${POLL_FLOOR_MS}`;
    } else if (MAX_VALUE[k] !== undefined && v > MAX_VALUE[k]) {
      return `${k} must be at most ${MAX_VALUE[k]}`;
    }
  }
  return null;
}

export function updateSettings(db, patch) {
  const error = validate(patch);
  if (error) return { ok: false, error };
  writeSettings(db, patch);
  return { ok: true, settings: getSettings(db) };
}

export function effectiveLimits(settings, userLimits) {
  const out = {};
  for (const k of USER_OVERRIDABLE) {
    const o = userLimits ? userLimits[k] : undefined;
    out[k] = Number.isInteger(o) && o >= 1 && o <= (MAX_VALUE[k] ?? Infinity) ? o : settings[k];
  }
  return out;
}
