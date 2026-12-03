// Options: server URL, optional Access service token, machine label, enabled toggle, and per
// store (v2 design 5.2) an enable switch, an account label, and the store's own settings fields
// from its registry entry (`settingsFields`, for example Target's reserve slots, v2 design 5.6).
// Stored in chrome.storage.local only (see store.js).
//
// A settings field is { key, label, hint, min, max, default }: a whole number from min to max.

import { ACCOUNT_LABEL_MAX, MACHINE_PATTERN } from './constants.js';
import { VENDORS } from '../vendors/index.js';

export const SETTINGS_KEY = 'settings';

export const DEFAULT_SETTINGS = Object.freeze({
  serverUrl: '',
  accessClientId: '',
  accessClientSecret: '',
  machine: '',
  enabled: true,
  // { [vendor id]: { enabled, accountLabel, ...its settings fields } }. A store with no entry
  // takes its defaults (vendorSettings below).
  vendors: Object.freeze({}),
});

const VENDOR_ID = /^[a-z0-9_-]{1,32}$/;

// Returns { ok: true, value } (value may be '' for "not set") or { ok: false, error }.
export function normalizeServerUrl(input) {
  const text = String(input ?? '').trim();
  if (text === '') return { ok: true, value: '' };
  let url;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: 'Enter a full URL such as https://app.example.com' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, error: 'The URL must start with http:// or https://' };
  }
  if (url.username || url.password) {
    return { ok: false, error: 'Do not put credentials in the URL' };
  }
  if (url.search || url.hash) {
    return { ok: false, error: 'The URL must not have a query string or fragment' };
  }
  return { ok: true, value: (url.origin + url.pathname).replace(/\/+$/, '') };
}

export function validateMachine(label) {
  const text = String(label ?? '').trim();
  if (text === '') return { ok: true, value: '' };
  if (!MACHINE_PATTERN.test(text)) {
    return {
      ok: false,
      error: 'Use 1 to 64 letters, digits, spaces, dots, dashes, or underscores',
    };
  }
  return { ok: true, value: text };
}

// The account label is the owner's own short text, sent to the server with each run record
// ("Circle account", "main account"). It must never hold a name or phone number. A name cannot
// be recognized, so the options page says so; what can be caught is refused: an email address,
// a phone number (seven or more digits), and control characters.
export function validateAccountLabel(label) {
  const text = String(label ?? '').trim().replace(/\s+/g, ' ');
  if (text === '') return { ok: true, value: '' };
  if (text.length > ACCOUNT_LABEL_MAX) {
    return { ok: false, error: `Use at most ${ACCOUNT_LABEL_MAX} characters` };
  }
  if (/\p{C}/u.test(text)) return { ok: false, error: 'Use plain text' };
  if (text.includes('@')) return { ok: false, error: 'Do not put an email address in the label' };
  if ((text.match(/\d/g) || []).length >= 7) {
    return { ok: false, error: 'Do not put a phone number or account number in the label' };
  }
  return { ok: true, value: text };
}

function settingsFieldsOf(vendor) {
  return vendor && Array.isArray(vendor.settingsFields) ? vendor.settingsFields : [];
}

// A settings field's value: a whole number from min to max (a string of digits is accepted).
// Returns { ok: true, value } with the field's default for an empty value, or { ok: false, error }.
export function validateSettingsField(field, input) {
  const text = typeof input === 'string' ? input.trim() : input;
  if (text === undefined || text === null || text === '') return { ok: true, value: field.default };
  const number = typeof text === 'string' && /^\d{1,9}$/.test(text) ? Number(text) : text;
  if (!Number.isInteger(number) || number < field.min || number > field.max) {
    return { ok: false, error: `${field.label}: use a whole number from ${field.min} to ${field.max}` };
  }
  return { ok: true, value: number };
}

// One store's settings, with its defaults: a store is enabled only when the owner turned it on,
// except a store whose registry entry says enabledByDefault (Safeway, as in v1). A store's own
// settings fields take their default when unset or out of range.
export function vendorSettings(settings, vendor) {
  const saved = settings && settings.vendors && typeof settings.vendors === 'object' ? settings.vendors[vendor.id] : null;
  const entry = saved && typeof saved === 'object' ? saved : {};
  const label = validateAccountLabel(entry.accountLabel);
  const out = {
    enabled: typeof entry.enabled === 'boolean' ? entry.enabled : vendor.enabledByDefault === true,
    accountLabel: label.ok ? label.value : '',
  };
  for (const field of settingsFieldsOf(vendor)) {
    const value = validateSettingsField(field, entry[field.key]);
    out[field.key] = value.ok ? value.value : field.default;
  }
  return out;
}

export function enabledVendors(settings, vendors) {
  return vendors.filter((vendor) => vendorSettings(settings, vendor).enabled);
}

// input.vendors: { [id]: { enabled, accountLabel, ...its settings fields } }. Errors for a store's
// label or its fields are keyed `vendor:<id>`. vendors: the registry, for each store's fields.
export function validateSettings(input, registry = VENDORS) {
  const errors = {};
  const url = normalizeServerUrl(input.serverUrl);
  if (!url.ok) errors.serverUrl = url.error;
  const machine = validateMachine(input.machine);
  if (!machine.ok) errors.machine = machine.error;
  const accessClientId = String(input.accessClientId ?? '').trim();
  const accessClientSecret = String(input.accessClientSecret ?? '').trim();
  if (Boolean(accessClientId) !== Boolean(accessClientSecret)) {
    errors.accessClientId = 'Set both the client ID and the secret, or neither';
  }
  const vendors = {};
  for (const [id, entry] of Object.entries(input.vendors || {})) {
    if (!VENDOR_ID.test(id) || !entry || typeof entry !== 'object') continue;
    const label = validateAccountLabel(entry.accountLabel);
    const problems = label.ok ? [] : [label.error];
    const out = { enabled: entry.enabled === true, accountLabel: label.ok ? label.value : '' };
    for (const field of settingsFieldsOf(registry.find((vendor) => vendor.id === id))) {
      const value = validateSettingsField(field, entry[field.key]);
      if (value.ok) out[field.key] = value.value;
      else problems.push(value.error);
    }
    if (problems.length > 0) errors[`vendor:${id}`] = problems.join('. ');
    vendors[id] = out;
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    settings: {
      serverUrl: url.value,
      accessClientId,
      accessClientSecret,
      machine: machine.value,
      enabled: input.enabled !== false,
      vendors,
    },
  };
}

export async function loadSettings(store) {
  const saved = await store.get(SETTINGS_KEY, {});
  return { ...DEFAULT_SETTINGS, ...saved };
}

export async function saveSettings(store, settings) {
  await store.set(SETTINGS_KEY, settings);
}

// A run needs a server URL and a machine label (the lease and run records name the machine).
export function missingSettings(settings) {
  const missing = [];
  if (!settings.serverUrl) missing.push('server URL');
  if (!settings.machine) missing.push('machine label');
  return missing;
}

// The origin pattern chrome.permissions wants, for example "https://app.example.com/*".
export function serverOriginPattern(serverUrl) {
  const url = new URL(serverUrl);
  return `${url.origin}/*`;
}
