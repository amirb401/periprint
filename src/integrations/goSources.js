// Goo (11q.co) source table, shared by the PWA and the server: which sources
// exist, their fields, the Goo endpoint paths, and how to read one response.
// Pure module (no DOM, no network).

export const GO_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// key -> { label, pro, sig (field whose change means "something new arrived"),
//          settle (wait for one identical poll before printing: values that the
//          server enriches a moment later, e.g. a celebrity's birthday), fields }
export const GO_SOURCES = {
  last: {
    label: 'Last search', pro: false, sig: 'query', settle: false,
    fields: [
      { key: 'query', label: 'Full search' },
      { key: 'first-word', label: 'First word' },
      { key: 'last-word', label: 'Last word' },
    ],
  },
  'last-deleted': {
    label: 'Last deleted (typed, then deleted)', pro: true, sig: 'last-deleted', settle: false,
    fields: [{ key: 'last-deleted', label: 'Deleted text' }],
  },
  'last-bd': {
    label: 'Celebrity birthday (searched)', pro: true, sig: 'query', settle: true,
    fields: [
      { key: 'bdOrQuery', label: 'Birthday (or the search if none found)' },
      { key: 'bd', label: 'Birthday only (DD/MM/YYYY)' },
      { key: 'daysalive', label: 'Days alive ("20,089 days")' },
      { key: 'daysAliveNumOrQuery', label: 'Days alive number (or the search)' },
      { key: 'combined', label: 'Name + birthday + days alive' },
      { key: 'query', label: 'The search itself' },
    ],
  },
  'last-deleted-bd': {
    label: 'Celebrity birthday (deleted)', pro: true, sig: 'query', settle: true,
    fields: [
      { key: 'bdOrQuery', label: 'Birthday (or the deleted text if none found)' },
      { key: 'bd', label: 'Birthday only (DD/MM/YYYY)' },
      { key: 'daysalive', label: 'Days alive ("19,105 days")' },
      { key: 'daysAliveNumOrQuery', label: 'Days alive number (or the deleted text)' },
      { key: 'combined', label: 'Name + birthday + days alive' },
      { key: 'query', label: 'The deleted text itself' },
    ],
  },
  autofill: {
    label: 'Autofill details', pro: true, sig: 'clean', settle: true,
    fields: [
      { key: 'Name', label: 'Full name' },
      { key: 'First', label: 'First name' },
      { key: 'Last', label: 'Last name' },
      { key: 'Bday', label: 'Birthday (DD/MM/YYYY)' },
      { key: 'StarSign', label: 'Star sign' },
      { key: 'DaysAlive', label: 'Days alive' },
      { key: 'Email', label: 'Email' },
      { key: 'Tel', label: 'Phone' },
      { key: 'Address', label: 'Address' },
      { key: 'Country', label: 'Country' },
      { key: 'clean', label: 'Everything (comma-separated)' },
    ],
  },
};

export const sourceFor = (key) => GO_SOURCES[key] || GO_SOURCES.last;
export const fieldsFor = (key) => sourceFor(key).fields;
export const defaultFieldFor = (key) => fieldsFor(key)[0].key;
export const validField = (source, field) => fieldsFor(source).some((f) => f.key === field);

// The one coercion rule for a source and field that came from outside (a client message):
// an unknown or non-string source is 'last' (own keys only, so never 'constructor');
// a field the source doesn't have is the source's default. Pass fieldKey a sourceKey result.
export const sourceKey = (key) => (typeof key === 'string' && Object.hasOwn(GO_SOURCES, key) ? key : 'last');
export const fieldKey = (source, field) => (validField(source, field) ? field : defaultFieldFor(source));

// Goo endpoint paths, relative to the Goo origin.
export const GO_PATHS = {
  last: (id) => `/api/last/${id}`,
  'last-deleted': (id) => `/pro-api/${id}/last-deleted`,
  autofill: (id) => `/pro-api/${id}/autofill`,
  'last-bd': (id) => `/pro-api/${id}/last-bd`,
  'last-deleted-bd': (id) => `/pro-api/${id}/last-deleted-bd`,
};

const str = (v) => (v == null ? '' : String(v)).trim();

// Turn one API response into { sig, value, error, fatal }.
// "No last query for 12" is a normal empty state, not an error.
export function readGo(source, json, field) {
  const src = sourceFor(source);
  if (!json || typeof json !== 'object') return { sig: '', value: '', error: 'Bad response from Go', fatal: false };
  if (json.error || json.status === 'error') {
    const msg = str(json.error || json.message);
    if (/^no last/i.test(msg)) return { sig: '', value: '', error: '', fatal: false };
    if (msg === 'go_redirected') return { sig: '', value: '', error: 'Go refused the request from PeriPrint’s server (redirected it)', fatal: true };
    if (msg === 'go_gateway_missing' || msg === 'go_gateway_refused') return { sig: '', value: '', error: 'PeriPrint’s Go connection isn’t set up on this site yet', fatal: true };
    if (msg === 'go_bad_json') return { sig: '', value: '', error: 'Bad response from Go', fatal: false, net: true };
    if (msg === 'go_challenged') return { sig: '', value: '', error: 'Go is busy', fatal: false, net: true };
    if (msg === 'go_gateway_unreachable' || msg === 'go_unreachable' || msg === 'gateway_busy') return { sig: '', value: '', error: 'Go connection unreachable', fatal: false, net: true };
    const fatal = /pro status|invalid goo_id/i.test(msg);
    return { sig: '', value: '', error: fatal && /pro/i.test(msg) ? 'This Goo ID isn’t PRO (or the ID is wrong)' : msg || 'Go returned an error', fatal };
  }
  return { sig: str(json[src.sig]), value: str(json[field || defaultFieldFor(source)]), error: '', fatal: false };
}
