// Options: server URL, optional Access service token, machine label, enabled toggle.
// Stored in chrome.storage.local only (see store.js).

import { MACHINE_PATTERN } from './constants.js';

export const SETTINGS_KEY = 'settings';

export const DEFAULT_SETTINGS = Object.freeze({
  serverUrl: '',
  accessClientId: '',
  accessClientSecret: '',
  machine: '',
  enabled: true,
});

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

export function validateSettings(input) {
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
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    settings: {
      serverUrl: url.value,
      accessClientId,
      accessClientSecret,
      machine: machine.value,
      enabled: input.enabled !== false,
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
