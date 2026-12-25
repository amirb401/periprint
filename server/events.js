// Event log for the sessions and the watch hub: stamps each event with the time, keeps a
// fired/peeked value only while storeValues is on, and writes auth_ok once per connection.
import { addEvent } from './repo/events.js';

const MAX_CONNS = 10_000; // connections the auth_ok throttle remembers

export function createEventLog({ db, getSettings, now }) {
  const authOkConns = new Set(); // insertion order: the oldest is forgotten first

  // true the first time a connection logs auth_ok.
  function firstAuthOk(connId) {
    if (authOkConns.has(connId)) return false;
    authOkConns.add(connId);
    if (authOkConns.size > MAX_CONNS) authOkConns.delete(authOkConns.values().next().value);
    return true;
  }

  // Never throws: a failed write is reported on stdout, metadata only (no value, no detail).
  return function logEvent(ev) {
    try {
      const { type, userId, deviceId, ip, source, field, value, detail, connId } = ev;
      if (type === 'auth_ok' && connId != null && !firstAuthOk(connId)) return;
      addEvent(db, {
        ts: now(), type, userId, deviceId, ip, source, field,
        value: value != null && getSettings().storeValues ? value : null,
        detail,
      });
    } catch (err) {
      console.error('event log failed:', ev?.type, err?.message);
    }
  };
}
