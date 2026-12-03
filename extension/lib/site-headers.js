// A store's fixed per-site request headers, read from the page's own traffic.
//
// Some stores' calls need values that are the same for every visitor and ship in the site's
// JavaScript (Safeway: an API key, a client ID, and a client secret; docs/safeway-api.md
// "Session and auth"). They must never be committed, so the extension reads them at runtime
// from the page's own traffic: background.js passes every request the page makes to the
// adapter's header URLs through observe() (chrome.webRequest, observe only: nothing is blocked
// or changed, and the page is not touched).
//
// An adapter describes its headers with a spec (vendors/<store>.js `siteHeaders`):
//   { key, urls, names, required }
//   key       the chrome.storage.session key the values are kept under
//   urls      the webRequest URL patterns to observe
//   names     the only header names ever kept, in their canonical spelling
//   required  the names a request must carry for its values to be taken
// Every other header (access tokens, cookies, anything else) is ignored: a token stays in the
// page. Values live in chrome.storage.session, which is memory only and cleared when the browser
// closes. Without a spec the capture is Safeway's, as in v1.

import { SAFEWAY_SITE_HEADERS } from '../vendors/safeway-site.js';

// v1 names for Safeway's spec.
export const SITE_HEADERS_KEY = SAFEWAY_SITE_HEADERS.key;
export const SITE_HEADER_URLS = [...SAFEWAY_SITE_HEADERS.urls];
export const REQUIRED_SITE_HEADERS = [...SAFEWAY_SITE_HEADERS.required];

const VALUE = /^[\x21-\x7e]{1,200}$/;

function compile(spec) {
  const names = new Map(spec.names.map((name) => [name.toLowerCase(), name]));
  const canonical = new Set(names.values());
  const complete = (headers) =>
    !!headers &&
    typeof headers === 'object' &&
    spec.required.every((name) => typeof headers[name] === 'string' && VALUE.test(headers[name])) &&
    Object.entries(headers).every(([name, value]) => canonical.has(name) && VALUE.test(value));
  // webRequest's requestHeaders ([{ name, value }]) to the fixed site headers, or null when the
  // request did not carry all the required ones.
  const pick = (requestHeaders) => {
    if (!Array.isArray(requestHeaders)) return null;
    const found = {};
    for (const header of requestHeaders) {
      if (!header || typeof header.name !== 'string' || typeof header.value !== 'string') continue;
      const name = names.get(header.name.toLowerCase());
      if (name && VALUE.test(header.value)) found[name] = header.value;
    }
    return complete(found) ? found : null;
  };
  return { complete, pick };
}

const SAFEWAY = compile(SAFEWAY_SITE_HEADERS);

// Safeway's headers from webRequest's requestHeaders (v1's signature).
export function pickSiteHeaders(requestHeaders, spec) {
  return (spec ? compile(spec) : SAFEWAY).pick(requestHeaders);
}

function same(a, b) {
  return JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
}

// store: lib/store.js over chrome.storage.session (or a test double). spec: the adapter's
// siteHeaders, Safeway's by default.
export function createSiteHeaderCapture({
  store,
  spec = SAFEWAY_SITE_HEADERS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const { complete, pick } = spec === SAFEWAY_SITE_HEADERS ? SAFEWAY : compile(spec);
  let current = null;
  const waiters = new Set();

  return {
    urls: [...spec.urls],

    // A chrome.webRequest.onBeforeSendHeaders listener. Never throws, never blocks.
    observe(details) {
      const found = pick(details && details.requestHeaders);
      if (!found || (current && same(current, found))) return;
      current = found;
      store.set(spec.key, found).catch(() => {});
      for (const wake of [...waiters]) wake(found);
    },

    // The headers last seen, or null. With waitMs, waits up to that long for the page to make
    // a call that carries them.
    async get({ waitMs = 0 } = {}) {
      if (current) return { ...current };
      const saved = await store.get(spec.key, null);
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
