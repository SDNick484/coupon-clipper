// The Target vendor adapter (v2 design 5.1 to 5.4): session check, the account fingerprint's
// account ID, and purchase history. `target` at the bottom is its entry in the vendor registry
// (vendors/index.js). Saving offers is issue #43 and is not here yet: listOffers() and clip()
// exist so the adapter has the interface, and say so when called. The core skips the offers
// step for a store that answers listOffers() with a `notImplemented` error (lib/steps.js).
//
// Target's calls only work from inside a target.com page (docs/target-api.md), so the adapter
// never calls Target itself. It is given `exec(func, args)`, which runs a function in the page's
// main world and returns its result. The functions that run there are pageReadSession and
// pageFetchJson below. They are serialized when injected, so they must stay self-contained: no
// imports and no references to anything outside their own body.
//
// Keys: Target's site keys (window.__CONFIG__.services) are read inside the page by
// pageFetchJson and put on the request there. They are not returned to the extension, not passed
// as arguments, not logged, and not committed. A failed call returns a status, never a body,
// since a body can hold account details.
//
// Safety: this module never signs in, never answers a challenge, and stops at the first one.
// A challenge (HTTP 435 or a px-captcha page) is thrown as an error with `challenge: true`, the
// adapter then refuses every further call this run (no retry, no second request), and the core
// stops the store (lib/steps.js). Only the paths named below are used.
//
// UNVERIFIED against the live site: a full run of this module. docs/target-api.md says what was
// captured; target-normalize.js lists the response fields that are assumptions.

import { DEFAULT_PACING } from '../lib/constants.js';
import { randomBetween } from '../lib/pacing.js';
import {
  NormalizeError,
  guestIdFrom,
  normalizeOnlineOrder,
  normalizeOrderHeader,
  normalizeStoreReceipt,
  orderListFrom,
} from './target-normalize.js';

export const TARGET_ID = 'target';
export const TARGET_NAME = 'Target';
export const TARGET_ORIGIN = 'https://www.target.com';
// The page a run opens when the owner has no target.com tab: the Circle offers grid (v2 design
// 5.1), which #43 also needs.
export const TARGET_SESSION_URL = `${TARGET_ORIGIN}/deals/all?facet=tap_to_apply`;

const API_ORIGIN = 'https://api.target.com';
const ORDER_HISTORY_PATH = '/guest_order_aggregations/v1/order_history';
const SAVED_OFFERS_FALLBACK_PATH = '/loyalty_guest_offerlists/v1/external';
// Where the page's own config names the saved-offers path (docs/target-api.md); preferred.
const SAVED_OFFERS_CONFIG_PATH = ['apiPlatform', 'apis', 'loyaltyGuestOfferLists', 'endpointPaths', 'getSavedOffersV1'];
const ORDER_PAGE_SIZE = 10;
const MAX_ORDER_PAGES = 100; // a sanity bound on paging: 1,000 orders per kind

// Pacing (v2 design 5.4). Between list pages: a random 1.2 to 2.2 s. Between receipt detail
// calls and clips: a random 0.9 to 1.8 s (CouponSweep's numbers). Stop: the first 435 or
// px-captcha, or 5 failures in a row. The history backfill takes at most 40 receipt details per
// run, newest first, until it catches up.
export const TARGET_MAX_RECEIPT_DETAILS = 40;
export const TARGET_PACING = Object.freeze({
  ...DEFAULT_PACING,
  listPauseMs: [1200, 2200],
  detailPauseMs: [900, 1800],
  clipPauseMs: [900, 1800],
  consecutiveFailureStop: 5,
  maxReceiptDetails: TARGET_MAX_RECEIPT_DETAILS,
});

// No offers are clipped by this adapter yet; #43 fills this in (every active "Coupons to apply"
// offer with added and auto_applied false, v2 design 5.1).
export const TARGET_CLIP_ALLOWLIST = Object.freeze([]);

export class NotImplementedError extends Error {
  constructor(what) {
    super(`${what} is not implemented yet`);
    this.name = 'NotImplementedError';
    this.notImplemented = true;
  }
}

export class TargetHttpError extends Error {
  constructor(status, detail) {
    super(detail ? `HTTP ${status} (${detail})` : `HTTP ${status}`);
    this.name = 'TargetHttpError';
    this.status = status;
  }
}

// HTTP 435 or a px-captcha page. Never answered, never retried. `challenge: true` is how the
// core recognizes a challenge from any adapter (lib/steps.js isChallengeError).
export class TargetChallengeError extends TargetHttpError {
  constructor(status) {
    super(status, 'a bot check; not answered');
    this.name = 'TargetChallengeError';
    this.challenge = true;
  }
}

// Something the run cannot fix by retrying: the page has no site keys.
export class TargetSetupError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TargetSetupError';
  }
}

// The adapter's isChallenge (v2 design 5.1): HTTP 435, a px-captcha body, or an HTML page where
// JSON was expected. Takes a pageFetchJson result.
export function isChallenge(response) {
  return Boolean(response && (response.status === 435 || response.captcha === true || response.html === true));
}

// ---- Runs in the target.com page (injected through chrome.scripting) ----------------------

// The store from the fiatsCookie cookie ("DSI_<n>" inside it), or null when the owner has not
// picked a store. Nothing else is read from the cookie.
export function pageReadSession() {
  try {
    let storeId = null;
    const found = document.cookie.match(/(?:^|;\s*)fiatsCookie=([^;]*)/);
    if (found) {
      let value = found[1];
      try {
        value = decodeURIComponent(value);
      } catch {
        // Use it as is.
      }
      const store = value.match(/DSI_(\d{1,10})/);
      if (store) storeId = store[1];
    }
    return { ok: true, storeId };
  } catch {
    return { ok: false };
  }
}

// req: { url, method, auth, configPath }. Same-origin-to-the-page fetch with the page's cookies.
// auth 'order' adds x-api-key from services.apiPlatform.apiKey; auth 'loyalty' adds x-api-key from
// services.apiPlatform.circleOfferLoyaltyKeys.loyaltyApiKey and Authorization from .loyaltyClientKey.
// The keys are read here and never returned. With configPath, the URL's path is the page
// config's value at that path under services (when it is a string), else the one in `url`.
//
// Returns { ok, status, json, notJson, html, captcha, error }. Never returns the body of a
// failed call, since it may carry account details.
export async function pageFetchJson(req) {
  try {
    const services = (window.__CONFIG__ && window.__CONFIG__.services) || {};
    const headers = { Accept: 'application/json' };
    if (req.auth === 'order' || req.auth === 'loyalty') {
      const platform = services.apiPlatform || {};
      const loyalty = platform.circleOfferLoyaltyKeys || {};
      const apiKey = req.auth === 'order' ? platform.apiKey : loyalty.loyaltyApiKey;
      if (typeof apiKey !== 'string' || apiKey === '') return { ok: false, status: 0, error: 'no site keys in the page' };
      headers['x-api-key'] = apiKey;
      if (req.auth === 'loyalty') {
        if (typeof loyalty.loyaltyClientKey !== 'string' || loyalty.loyaltyClientKey === '') {
          return { ok: false, status: 0, error: 'no site keys in the page' };
        }
        headers.Authorization = loyalty.loyaltyClientKey;
      }
    }
    let url = req.url;
    if (Array.isArray(req.configPath)) {
      let value = services;
      for (const key of req.configPath) value = value == null ? undefined : value[key];
      if (typeof value === 'string' && /^[A-Za-z0-9_\/.-]{1,200}$/.test(value)) {
        const from = new URL(req.url);
        url = `${from.origin}/${value.replace(/^\/+/, '')}${from.search}`;
      }
    }
    const response = await fetch(url, { method: req.method || 'GET', credentials: 'include', headers });
    const type = (response.headers && response.headers.get('content-type')) || '';
    const text = await response.text();
    const captcha = /px-captcha/i.test(text);
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return {
      ok: response.ok,
      status: response.status,
      json: response.ok && !captcha ? json : null,
      notJson: response.ok && json === null,
      html: json === null && /text\/html/i.test(type),
      captcha,
    };
  } catch {
    return { ok: false, status: 0, error: 'network error' };
  }
}

// ---- Runs in the extension ------------------------------------------------------------

function orderHistoryUrl(kind, page, pageSize) {
  const online = kind === 'online';
  // Online orders still being placed would be stored as they are now and never updated (a
  // receipt already stored is skipped whole), so the online list leaves them out.
  const query = [
    `page_number=${page}`,
    `page_size=${pageSize}`,
    `order_purchase_type=${online ? 'ONLINE' : 'STORE'}`,
    `pending_order=${online ? 'false' : 'true'}`,
    'shipt_status=true',
  ].join('&');
  return `${API_ORIGIN}${ORDER_HISTORY_PATH}?${query}`;
}

function newestFirst(a, b) {
  const key = (h) => `${h.purchase_date}T${h.purchase_time || '00:00'}`;
  return key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0;
}

// exec(func, args): runs func in the target.com page (lib/session-tab.js).
// sleep(ms), random(): the pacing between list pages. timeZone: the IANA zone for UTC dates
// (default: this machine's).
export function createTargetAdapter({
  exec,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
  timeZone,
}) {
  const pacing = TARGET_PACING;
  const listed = new Map(); // receipt_id -> normalized store header
  const online = new Map(); // receipt_id -> the whole online receipt, built from the order list
  let warnings = [];
  let calls = 0;
  let challenged = null;

  // One call into the page. Paced (a random list pause after the first call of the run) unless
  // the caller paces it itself. After a challenge no further call is made.
  async function call(request, { paced = true } = {}) {
    if (challenged !== null) throw new TargetChallengeError(challenged);
    if (paced && calls > 0) await sleep(randomBetween(random, ...pacing.listPauseMs));
    calls += 1;
    const result = await exec(pageFetchJson, [request]);
    if (!result) throw new TargetHttpError(0, 'the page did not answer');
    if (isChallenge(result)) {
      challenged = result.status || 435;
      throw new TargetChallengeError(challenged);
    }
    if (!result.ok) {
      if (result.error === 'no site keys in the page') throw new TargetSetupError(result.error);
      throw new TargetHttpError(result.status, result.error);
    }
    return result.json;
  }

  async function listStream(kind, known, limit) {
    const headers = [];
    let unknown = 0;
    for (let page = 1; page <= MAX_ORDER_PAGES; page += 1) {
      const json = await call({ url: orderHistoryUrl(kind, page, ORDER_PAGE_SIZE), method: 'GET', auth: 'order' });
      const { orders, totalPages } = orderListFrom(json);
      orders.forEach((raw, index) => {
        try {
          let header;
          if (kind === 'online') {
            const receipt = normalizeOnlineOrder(raw, { timeZone });
            if (receipt === null) return;
            online.set(receipt.receipt_id, receipt);
            const { line_items: _lines, ...rest } = receipt;
            header = rest;
          } else {
            header = normalizeOrderHeader(raw, 'store', { timeZone });
            listed.set(header.receipt_id, header);
          }
          headers.push(header);
          if (!known.has(header.receipt_id)) unknown += 1;
        } catch (err) {
          if (!(err instanceof NormalizeError)) throw err;
          warnings.push(`${kind} order list entry ${index + 1} on page ${page}: ${err.message}`);
        }
      });
      if (orders.length === 0 || (totalPages !== null && page >= totalPages)) break;
      // Enough new ones for this run's cap: older pages wait for a later run.
      if (limit !== null && unknown >= limit) break;
    }
    return headers;
  }

  return {
    id: TARGET_ID,
    name: TARGET_NAME,
    origin: TARGET_ORIGIN,
    sessionUrl: TARGET_SESSION_URL,
    clipAllowlist: TARGET_CLIP_ALLOWLIST,
    pacing,
    isChallenge,

    // The account's own ID (`guest_id`), from the first order history page, or null. The core
    // hashes it for the account fingerprint and drops it (lib/fingerprint.js); it is never
    // stored, logged, or sent as it is.
    async accountId() {
      const json = await call({ url: orderHistoryUrl('store', 1, 1), method: 'GET', auth: 'order' });
      return guestIdFrom(json);
    },

    // { signedIn, storeId }. Signed in when the saved-offers GET answers 200; 401 or 403 is
    // signed out. Never signs in.
    async checkSession() {
      try {
        await call({
          url: `${API_ORIGIN}${SAVED_OFFERS_FALLBACK_PATH}`,
          method: 'GET',
          auth: 'loyalty',
          configPath: SAVED_OFFERS_CONFIG_PATH,
        });
      } catch (err) {
        if (err instanceof TargetHttpError && !err.challenge && (err.status === 401 || err.status === 403)) {
          return { signedIn: false, storeId: null };
        }
        throw err;
      }
      // #43 reads capacity() (user_meta_data total_earned_slots and total_filled_slots) from this
      // same response; nothing in it is kept here.
      const page = await exec(pageReadSession, []);
      return { signedIn: true, storeId: page && page.ok && page.storeId ? String(page.storeId) : null };
    },

    // Normalized receipt headers, newest first, store and online orders together. The core
    // passes { known, limit }: the IDs the server has and the most receipt details it will
    // fetch. Paging stops once `limit` new orders are found, since the rest wait for a later
    // run. Entries that cannot be normalized are skipped and reported through takeWarnings().
    async listReceipts({ known = [], limit = null } = {}) {
      const knownIds = known instanceof Set ? known : new Set(known);
      const cap = Number.isInteger(limit) && limit > 0 ? limit : null;
      listed.clear();
      online.clear();
      const store = await listStream('store', knownIds, cap);
      let both = store;
      try {
        both = store.concat(await listStream('online', knownIds, cap));
      } catch (err) {
        if (err.challenge || err instanceof TargetSetupError) throw err;
        // Online history is an extra (v2 design 10): its failure does not lose the store receipts.
        warnings.push(`online orders could not be listed: ${err.message}`);
      }
      return both.sort(newestFirst);
    },

    takeWarnings() {
      const taken = warnings;
      warnings = [];
      return taken;
    },

    // One receipt with line items, in the server's payload shape. A store receipt is one call
    // (paced by the core); an online order is already complete from the list.
    async getReceipt(id) {
      if (online.has(id)) return structuredClone(online.get(id));
      if (!listed.has(id)) throw new Error(`receipt ${id} was not in the list`);
      const json = await call(
        {
          url: `${API_ORIGIN}/post_orders/v1/orders/${encodeURIComponent(id)}/store`,
          method: 'GET',
          auth: 'order',
        },
        { paced: false },
      );
      return normalizeStoreReceipt(json, listed.get(id), { timeZone });
    },

    // Issue #43 (Target saving) builds on the next four. listOffers and clip answer with a
    // notImplemented error until then; capacity() and unclip(offer) are added with them, and
    // checkSession's saved-offers response is where capacity() reads its numbers.
    async listOffers() {
      throw new NotImplementedError('listOffers');
    },

    async clip(_offer) {
      throw new NotImplementedError('clip');
    },
  };
}

// Target's entry in the vendor registry (vendors/index.js). The static members are the
// adapter's own (the core reads them before any tab is open); createAdapter makes the adapter
// for one run, inside the session tab. Target starts disabled: the owner turns it on in options.
export const target = Object.freeze({
  id: TARGET_ID,
  name: TARGET_NAME,
  origin: TARGET_ORIGIN,
  sessionUrl: TARGET_SESSION_URL,
  clipAllowlist: TARGET_CLIP_ALLOWLIST,
  pacing: TARGET_PACING,
  isChallenge,
  hasAccountId: true, // the account fingerprint (v2 design 5.2)
  createAdapter: (options) => createTargetAdapter(options),
});
