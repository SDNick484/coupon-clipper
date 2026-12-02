// Safeway's fixed per-site request headers (docs/safeway-api.md "Session and auth").
//
// The offer and clip calls need an API key, a client ID, and a client secret that are the same
// for every visitor: they ship in the site's JavaScript. They must never be committed, so the
// extension reads them at runtime from the page's own traffic: background.js passes every
// request the page makes to www.safeway.com/abs/pub/ through observe() (chrome.webRequest,
// observe only: nothing is blocked or changed, and the page is not touched).
//
// Only the five fixed header names below are kept. The access token headers (SWY_SSO_TOKEN,
// X-swyConsumerDirectoryPro) and everything else are ignored: the token stays in the page and
// is read from its cookie there (vendors/safeway.js). Values live in chrome.storage.session,
// which is memory only and cleared when the browser closes.

export const SITE_HEADERS_KEY = 'safewaySiteHeaders';
export const SITE_HEADER_URLS = ['https://www.safeway.com/abs/pub/*'];

const NAMES = new Map([
  ['x-swy_version', 'X-SWY_VERSION'],
  ['x-swy_banner', 'X-SWY_BANNER'],
  ['x-swy_api_key', 'X-SWY_API_KEY'],
  ['x-ibm-client-id', 'X-IBM-Client-Id'],
  ['x-ibm-client-secret', 'X-IBM-Client-Secret'],
]);
export const REQUIRED_SITE_HEADERS = ['X-SWY_API_KEY', 'X-IBM-Client-Id', 'X-IBM-Client-Secret'];
const VALUE = /^[\x21-\x7e]{1,200}$/;

function complete(headers) {
  return (
    !!headers &&
    typeof headers === 'object' &&
    REQUIRED_SITE_HEADERS.every((name) => typeof headers[name] === 'string' && VALUE.test(headers[name])) &&
    Object.entries(headers).every(([name, value]) => [...NAMES.values()].includes(name) && VALUE.test(value))
  );
}

// webRequest's requestHeaders ([{ name, value }]) to the fixed site headers, or null when the
// request did not carry all three required ones.
export function pickSiteHeaders(requestHeaders) {
  if (!Array.isArray(requestHeaders)) return null;
  const found = {};
  for (const header of requestHeaders) {
    if (!header || typeof header.name !== 'string' || typeof header.value !== 'string') continue;
    const name = NAMES.get(header.name.toLowerCase());
    if (name && VALUE.test(header.value)) found[name] = header.value;
  }
  return complete(found) ? found : null;
}

function same(a, b) {
  return JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
}

// store: lib/store.js over chrome.storage.session (or a test double).
export function createSiteHeaderCapture({ store, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let current = null;
  const waiters = new Set();

  return {
    // A chrome.webRequest.onBeforeSendHeaders listener. Never throws, never blocks.
    observe(details) {
      const found = pickSiteHeaders(details && details.requestHeaders);
      if (!found || (current && same(current, found))) return;
      current = found;
      store.set(SITE_HEADERS_KEY, found).catch(() => {});
      for (const wake of [...waiters]) wake(found);
    },

    // The headers last seen, or null. With waitMs, waits up to that long for the page to make
    // a call that carries them.
    async get({ waitMs = 0 } = {}) {
      if (current) return { ...current };
      const saved = await store.get(SITE_HEADERS_KEY, null);
      if (!current && complete(saved)) current = saved;
      if (current) return { ...current };
      if (waitMs <= 0) return null;
      return new Promise((resolve) => {
        const wake = (value) => {
          clearTimer(timer);
          waiters.delete(wake);
          resolve(value ? { ...value } : null);
        };
        const timer = setTimer(() => wake(null), waitMs);
        waiters.add(wake);
      });
    },
  };
}
