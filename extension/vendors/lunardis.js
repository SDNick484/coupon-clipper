// The Lunardi's vendor adapter (v2 design 5.1, 5.4, 5.5): Lunardi's loyalty program runs on
// AppCard, so this adapter works on a top-level appcard.com tab and calls AppCard's own web API
// from it (docs/appcard-api.md). `lunardis` at the bottom is its entry in the vendor registry
// (vendors/index.js).
//
// Like Safeway's, the adapter never calls the site itself. It is given `exec(func, args)`, which
// runs a function in the page's main world. The one function that runs there is pageAppCard
// below. It is serialized when injected, so it must stay self-contained: no imports and no
// references to anything outside its own body.
//
// Secrets stay in the page. AppCard's session token rides in the request path
// (/baseapi/1.0/token/<token>/...): pageAppCard finds it in the page, builds the URL there, and
// never returns it. The same goes for `api_key` and `branch_id`, which are read at runtime and
// never committed. The customer ID leaves the page for one purpose, accountId(), and the core
// hashes it into the account fingerprint (lib/fingerprint.js) and drops it. Errors the adapter
// raises carry a status and a short fixed phrase, never a URL (the token is in it) or a body.
//
// Safety (design 5.4): this module never signs in, never enters a phone number or code, never
// answers a challenge, and clips only offers whose `offerType` is on LUNARDIS_CLIP_TYPES (the
// server's CLIP_ALLOWLIST_TYPES in server/coupon_clipper/ingest.py is the same list). A sign-in
// modal on the page or a 401 stops this store only.
//
// Captured on the real site (docs/appcard-api.md): the offer, clip, receipt-list, and receipt
// paths, the response shapes, and where the page keeps each value (see pageAppCard). The activate
// answers 200 with no JSON, labelled text/html (first live run). UNVERIFIED:
// how long the session lasts (scheduled runs will measure it), the sign-in modal check, and the
// answer to a repeated activate.

import { randomBetween } from '../lib/pacing.js';
import { cleanId, safeMessage } from './safeway-normalize.js';
import {
  mergeOfferLists,
  normalizeOfferList,
  normalizeOrdersCount,
  normalizeOrdersMonth,
  normalizeReceiptDetail,
} from './lunardis-normalize.js';

export const LUNARDIS_ID = 'lunardis';
export const LUNARDIS_NAME = "Lunardi's";
export const LUNARDIS_ORIGIN = 'https://appcard.com';
export const LUNARDIS_SESSION_URL = `${LUNARDIS_ORIGIN}/app/available-coupons`;

// Clipping (design 5.4 step 4, v2 5.1). The registry's clipAllowlist is the offer `program`
// (always 'appcard'); what is really allowed is decided by offerType. Both lists mirror
// CLIP_ALLOWLIST and CLIP_ALLOWLIST_TYPES in server/coupon_clipper/ingest.py: widen them together,
// by a reviewed change, and only for a type known not to spend points.
export const LUNARDIS_CLIP_ALLOWLIST = Object.freeze(['appcard']);
export const LUNARDIS_CLIP_TYPES = Object.freeze(['buy_x_get_y_at_z_dollars_off_trig_list']);

// v2 design 5.4: one offer list page (page size 1000), a random 0.3 to 0.8 s before each clip and
// a 15 to 25 s pause every 12, receipt detail calls at the clip delay, 5 failures in a row stop.
// The receipt list is one call per month with visits, paced at the same 0.3 to 0.8 s.
export const LUNARDIS_PACING = Object.freeze({
  listPauseMs: [300, 800],
  detailPauseMs: [300, 800],
  clipPauseMs: [300, 800],
  clipBatchSize: 12,
  clipBatchPauseMs: [15000, 25000],
  consecutiveFailureStop: 5,
});

const PAGE_SIZE = 1000;
const BASE = '/baseapi/1.0';
// Placeholders ({token}, {branch_id}, {merchant}, {api_key}, {auth_token}) are filled in inside
// the page (pageAppCard), so no secret is ever in a request the adapter makes.
const OFFERS_ALL = `${BASE}/token/{token}/offers/unclipped_recommendation_flag`
  + `?include_upc=true&page_size=${PAGE_SIZE}&page_number=0&branch_id={branch_id}&unclipped_only=False&source=web_desktop`;
const OFFERS_PROBE = `${BASE}/token/{token}/offers/unclipped_recommendation_flag`
  + '?include_upc=true&page_size=1&page_number=0&branch_id={branch_id}&unclipped_only=False&source=web_desktop';
const OFFERS_CLIPPED = `${BASE}/token/{token}/offers/clipped`
  + `?page_size=${PAGE_SIZE}&page_number=0&branch_id={branch_id}&include_upc=true&source=web_desktop`;
const ACTIVATE = (offerId) => `${BASE}/token/{token}/offers/${encodeURIComponent(offerId)}/activate`
  + '?source=web_desktop&referrer=web_desktop&branchId={branch_id}&ac_medium=website&ac_device=desktop';
const ORDERS_COUNT = `${BASE}/merchant/{merchant}/ordersCount`;
const ORDERS = ({ year, month }) => `${BASE}/merchant/{merchant}/${year}/${String(month).padStart(2, '0')}/orders`
  + '?branch_id={branch_id}';
// The list calls send the api key and the authentication token as headers; without them the
// answer is a 403 "Invalid token passed".
const LIST_HEADERS = Object.freeze({ 'api-key': '{api_key}', 'x-authentication-token': '{auth_token}' });
const RECEIPT = (receiptId) => `${BASE}/merchant/{merchant}/receipts/${encodeURIComponent(receiptId)}`
  + '?authenticationToken={auth_token}';

export class LunardisHttpError extends Error {
  constructor(status, detail) {
    super(detail ? `HTTP ${status} (${detail})` : `HTTP ${status}`);
    this.name = 'LunardisHttpError';
    this.status = status;
  }
}

// A 401 or an HTML page where JSON was expected (the sign-in modal's page): the session is gone
// or needs the owner. It is never answered or retried. `challenge: true` is how the core
// recognizes it from any adapter (lib/steps.js isChallengeError).
export class LunardisChallengeError extends LunardisHttpError {
  constructor(status) {
    super(status, 'signed out or a sign-in page; not answered');
    this.name = 'LunardisChallengeError';
    this.challenge = true;
  }
}

// Something the run cannot fix by retrying: no token, branch, or merchant found in the page.
export class LunardisSetupError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LunardisSetupError';
  }
}

// The adapter's isChallenge (v2 design 5.1): a pageAppCard fetch result that is a 401, an HTML
// page, or a page with the sign-in modal open.
export function isChallenge(response) {
  return Boolean(response && (response.status === 401 || response.html || response.signInModal));
}

// ---- Runs in the appcard.com page (injected through chrome.scripting) --------------------

// req.op is 'session' (what the page holds, as yes or no), 'account' (the customer ID, for the
// fingerprint only), or 'fetch'. A fetch fills these placeholders in req.url and in the values of
// req.headers, inside the page: {token} (the path token), {branch_id}, {merchant}, {api_key},
// and {auth_token} (the authenticationToken). In a URL a value is percent-encoded; in a header it
// is used as is. No value is ever returned.
//
// Where each value lives (captured live, docs/appcard-api.md "Session and keys"):
//   merchant     the page's own request URLs, /baseapi/1.0/merchant/<merchant>/...
//   path token   localStorage, under the key String(merchant); else the page's own request URLs
//   api key      the api_key or api-key query value in the page's own request URLs
//   auth token   IndexedDB database ac-cache, store ac-kv, key ac:cache:appcard.com:<merchant>:base;
//                the value's .value is a JSON string whose .authenticationToken is the token
//   branch_id    the page's own request URLs
//   customer ID  the page's own request URLs, /baseapi/1.0/customers/<customerId>/...
//
// Returns { ok, ... }. For a fetch: { ok, status, json, html, message, error }. `html` is true
// when the answer is an HTML document where JSON was expected (a sign-in page). The body of a
// failed call is never returned, only a short message with long digit runs masked.
export async function pageAppCard(req) {
  try {
    let own = [];
    try {
      own = performance.getEntriesByType('resource')
        .map((entry) => entry.name)
        .filter((name) => /^https:\/\/appcard\.com\/baseapi\//.test(name))
        .reverse(); // newest first
    } catch {
      own = [];
    }
    const fromUrls = (pattern) => {
      for (const name of own) {
        const found = name.match(pattern);
        if (found) {
          try {
            return decodeURIComponent(found[1]);
          } catch {
            return found[1];
          }
        }
      }
      return null;
    };
    const merchant = fromUrls(/\/baseapi\/1\.0\/merchant\/([^/?#]+)/);
    let token = null;
    try {
      const stored = merchant ? window.localStorage.getItem(String(merchant)) : null;
      if (typeof stored === 'string' && stored.trim() !== '') token = stored.trim();
    } catch {
      token = null;
    }
    token = token || fromUrls(/\/baseapi\/1\.0\/token\/([^/?#]+)/);
    const branch = fromUrls(/[?&]branch_?[Ii]d=([^&#]+)/);

    if (req.op === 'session') {
      let signInModal = false;
      try {
        for (const el of document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal')) {
          const box = el.getBoundingClientRect();
          const shown = box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== 'hidden';
          if (shown && (el.querySelector('input[type="tel"]') || /sign in|log in|verification code/i.test(el.textContent || ''))) {
            signInModal = true;
            break;
          }
        }
      } catch {
        signInModal = false;
      }
      return { ok: true, hasToken: Boolean(token), hasBranch: Boolean(branch), hasMerchant: Boolean(merchant), signInModal };
    }
    if (req.op === 'account') {
      return { ok: true, customerId: fromUrls(/\/baseapi\/1\.0\/customers\/([^/?#]+)/) };
    }

    // The authenticationToken, from IndexedDB. Read only when a request asks for it.
    const readAuthToken = () => new Promise((resolve) => {
      try {
        if (!merchant) return resolve(null);
        const open = indexedDB.open('ac-cache');
        open.onerror = () => resolve(null);
        open.onsuccess = () => {
          try {
            const db = open.result;
            const get = db.transaction('ac-kv', 'readonly').objectStore('ac-kv')
              .get(`ac:cache:appcard.com:${merchant}:base`);
            get.onerror = () => {
              db.close();
              resolve(null);
            };
            get.onsuccess = () => {
              db.close();
              try {
                const entry = get.result;
                const parsed = JSON.parse(entry && entry.value);
                resolve(parsed && typeof parsed.authenticationToken === 'string' && parsed.authenticationToken !== ''
                  ? parsed.authenticationToken
                  : null);
              } catch {
                resolve(null);
              }
            };
          } catch {
            resolve(null);
          }
        };
      } catch {
        resolve(null);
      }
    });

    // op 'fetch'
    const names = ['token', 'branch_id', 'merchant', 'api_key', 'auth_token'];
    const headers = { Accept: 'application/json' };
    for (const [name, value] of Object.entries(req.headers || {})) headers[name] = String(value);
    const wanted = (marker) => String(req.url).includes(marker)
      || Object.values(req.headers || {}).some((v) => String(v).includes(marker));
    const apiKey = (() => {
      for (const name of own) {
        const found = name.match(/[?&]api[-_]key=([^&#]+)/i);
        if (found) {
          try {
            return decodeURIComponent(found[1]);
          } catch {
            return found[1];
          }
        }
      }
      return null;
    })();
    const values = { token, branch_id: branch, merchant, api_key: apiKey };
    if (wanted('{auth_token}')) values.auth_token = await readAuthToken();
    let url = String(req.url);
    for (const name of names) {
      const marker = `{${name}}`;
      if (!wanted(marker)) continue;
      if (!values[name]) return { ok: false, status: 0, error: `no ${name} in the page` };
      url = url.split(marker).join(encodeURIComponent(values[name]));
      for (const header of Object.keys(headers)) headers[header] = headers[header].split(marker).join(values[name]);
    }
    const response = await fetch(url, {
      method: req.method || 'GET',
      credentials: 'include',
      headers,
    });
    const type = (response.headers && response.headers.get('content-type')) || '';
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    let message = null;
    if (!response.ok && json && typeof json === 'object') {
      const first = Array.isArray(json.errors) ? json.errors[0] : null;
      const raw = [json.message, json.error_message, json.errorMessage, json.error && json.error.message,
        typeof json.error === 'string' ? json.error : null, first && first.title]
        .find((v) => typeof v === 'string' && v.trim() !== '');
      if (raw) message = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\d{6,}/g, '#').slice(0, 200);
    }
    return {
      ok: response.ok,
      status: response.status,
      json: response.ok ? json : null,
      // An HTML page, not just an HTML label: the activate's own 200 is labelled text/html and
      // carries no JSON, and it is a success.
      html: json === null && /text\/html/i.test(type) && /^\s*<(?:!doctype|html)\b/i.test(text),
      message,
    };
  } catch {
    return { ok: false, status: 0, error: 'network error' };
  }
}

// ---- Runs in the extension ------------------------------------------------------------

const ALREADY_CLIPPED = /already\s+(?:been\s+)?(?:clipped|activated|added)/i;

// exec(func, args): runs func in the appcard.com page (lib/session-tab.js).
// sleep(ms), random(): the pacing between list calls.
export function createLunardisAdapter({
  exec,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
}) {
  let warnings = [];
  const listed = new Map(); // receipt_id -> normalized header

  async function call(request) {
    const result = await exec(pageAppCard, [{ op: 'fetch', ...request }]);
    if (!result) throw new LunardisHttpError(0, 'the page did not answer');
    if (isChallenge(result)) throw new LunardisChallengeError(result.status);
    if (!result.ok) {
      if (/^no (token|branch_id|merchant|api_key|auth_token) in the page$/.test(result.error || '')) {
        throw new LunardisSetupError(`${result.error} (signed out, or this page does not show it yet)`);
      }
      const error = new LunardisHttpError(result.status, safeMessage(result.error || result.message));
      error.detail = safeMessage(result.message);
      throw error;
    }
    return result;
  }

  const adapter = {
    id: LUNARDIS_ID,
    name: LUNARDIS_NAME,
    origin: LUNARDIS_ORIGIN,
    sessionUrl: LUNARDIS_SESSION_URL,
    clipAllowlist: LUNARDIS_CLIP_ALLOWLIST,
    pacing: LUNARDIS_PACING,
    isChallenge,

    // The AppCard customer ID, read in the page. Used only to compute the account fingerprint:
    // the core hashes it and drops it (lib/fingerprint.js). Null when the page does not show one,
    // in which case the core saves and clips nothing for this store.
    async accountId() {
      const found = await exec(pageAppCard, [{ op: 'account' }]);
      return found && found.ok && typeof found.customerId === 'string' ? found.customerId : null;
    },

    // Signed in when the page has a token and a sign-in modal is not open and the offer list
    // answers 200 (v2 design 5.1). Never signs in. storeId is null: the branch ID stays in the page.
    async checkSession() {
      const page = await exec(pageAppCard, [{ op: 'session' }]);
      if (!page || page.ok !== true || !page.hasToken || page.signInModal) return { signedIn: false, storeId: null };
      try {
        await call({ url: OFFERS_PROBE, method: 'GET' });
      } catch (err) {
        if (err instanceof LunardisChallengeError && err.status === 401) return { signedIn: false, storeId: null };
        if (err instanceof LunardisHttpError && err.status === 403) return { signedIn: false, storeId: null };
        throw err;
      }
      return { signedIn: true, storeId: null };
    },

    // The receipt headers, newest first: ordersCount names the months with visits, then one
    // call per month lists them (a pause between calls). Entries that cannot be normalized are
    // skipped and reported through takeWarnings().
    async listReceipts() {
      const months = normalizeOrdersCount((await call({ url: ORDERS_COUNT, method: 'GET', headers: LIST_HEADERS })).json);
      const headers = [];
      listed.clear();
      for (const month of months) {
        await sleep(randomBetween(random, ...LUNARDIS_PACING.listPauseMs));
        const answer = await call({ url: ORDERS(month), method: 'GET', headers: LIST_HEADERS });
        const found = normalizeOrdersMonth(answer.json, month);
        warnings.push(...found.warnings);
        for (const header of found.headers) {
          if (listed.has(header.receipt_id)) continue;
          listed.set(header.receipt_id, header);
          headers.push(header);
        }
      }
      return headers;
    },

    takeWarnings() {
      const taken = warnings;
      warnings = [];
      return taken;
    },

    // One receipt in the server's payload shape. Cookies and the authenticationToken in the
    // query, no headers.
    async getReceipt(id) {
      const receiptId = cleanId(id);
      if (receiptId === null) throw new Error('refusing a receipt without a valid id');
      const result = await call({ url: RECEIPT(receiptId), method: 'GET' });
      return normalizeReceiptDetail(result.json, listed.get(receiptId) || { receipt_id: receiptId });
    },

    // The whole gallery plus the clipped list, as one snapshot (the server expires any offer a
    // snapshot leaves out, so clipped offers must be in it). Offers that cannot be normalized
    // are left out and reported through takeWarnings().
    async listOffers() {
      const all = normalizeOfferList((await call({ url: OFFERS_ALL, method: 'GET' })).json);
      const clipped = normalizeOfferList((await call({ url: OFFERS_CLIPPED, method: 'GET' })).json, { clipped: true });
      warnings.push(...all.warnings, ...clipped.warnings);
      for (const [label, count] of [['gallery', all.offers.length], ['clipped list', clipped.offers.length]]) {
        if (count >= PAGE_SIZE) warnings.push(`the ${label} filled a page of ${PAGE_SIZE}, so offers may be missing`);
      }
      return mergeOfferLists(all.offers, clipped.offers);
    },

    // Whether this offer's type is on the allowlist. The clip step asks this before it counts an
    // offer as a clip target, so an offer of any other type is recorded and never attempted.
    canClip(offer) {
      return Boolean(offer)
        && LUNARDIS_CLIP_ALLOWLIST.includes(offer.program)
        && LUNARDIS_CLIP_TYPES.includes(offer.program_type);
    },

    // Activates one normalized offer. Returns { ok, alreadyClipped?, error?, httpStatus?, stop? };
    // `stop` means clipping should stop now (sign-in page or 401, or no session in the page).
    async clip(offer) {
      if (!adapter.canClip(offer)) {
        // The clip step filters first. This is the second lock on the same door.
        throw new Error(`refusing to clip type ${offer && offer.program_type}: not on the allowlist`);
      }
      const offerId = cleanId(offer.offer_id);
      if (offerId === null) throw new Error('refusing to clip an offer without a valid id');
      try {
        await call({ url: ACTIVATE(offerId), method: 'PUT' });
        return { ok: true };
      } catch (err) {
        if (err instanceof LunardisChallengeError || err instanceof LunardisSetupError) {
          return { ok: false, stop: true, error: err.message, httpStatus: err.status || undefined };
        }
        if (err instanceof LunardisHttpError) {
          if (ALREADY_CLIPPED.test(err.detail || '')) return { ok: true, alreadyClipped: true };
          return { ok: false, error: err.message, httpStatus: err.status || undefined };
        }
        throw err;
      }
    },
  };
  return adapter;
}

// Lunardi's entry in the vendor registry (vendors/index.js). The static members are the
// adapter's own (the core reads them before any tab is open); createAdapter makes the adapter
// for one run, inside the session tab. hasAccountId: the adapter has accountId(), so the core
// sends the account fingerprint with every ingest request for this store. No siteHeaders:
// AppCard's keys are read from the page by the adapter itself.
export const lunardis = Object.freeze({
  id: LUNARDIS_ID,
  name: LUNARDIS_NAME,
  origin: LUNARDIS_ORIGIN,
  sessionUrl: LUNARDIS_SESSION_URL,
  clipAllowlist: LUNARDIS_CLIP_ALLOWLIST,
  pacing: LUNARDIS_PACING,
  isChallenge,
  hasAccountId: true,
  createAdapter: (options) => createLunardisAdapter(options),
});

