// The Target vendor adapter (v2 design 5.1 to 5.4): session check, the account fingerprint's
// account ID, purchase history, and saving offers: the "Coupons to apply" grid (listOffers), the
// account's saved-offer slots (capacity), save (clip), and unsave (unclip). `target` at the
// bottom is its entry in the vendor registry (vendors/index.js). Which offers to save and unsave
// is not decided here: the core asks the server for a save plan (lib/steps.js, v2 design 5.3),
// and unclip is only ever called on an ID that plan put in `unsave`.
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
// captured; target-normalize.js lists the response fields that are assumptions. The save and
// unsave requests in particular were never seen (docs/target-api.md "Saving and unsaving"):
//   - save: POST <postOfferV1 path>/<offer id>?location_id=<store>, no body, with the loyalty
//     headers. The path comes from the page config; the method, the query, the empty body, and
//     the headers follow CouponSweep's content/target.js (MIT, see NOTICE). No code is copied.
//   - unsave: DELETE <deleteOfferV1 path>/<offer id>?location_id=<store>, the same shape. Only
//     the path name is known (from the page config); the method is the name's, and the rest is
//     assumed to match the save. CouponSweep never unsaves.

import { DEFAULT_PACING } from '../lib/constants.js';
import { randomBetween } from '../lib/pacing.js';
import {
  NormalizeError,
  PROGRAM_BONUS,
  PROGRAM_COUPON,
  guestIdFrom,
  normalizeOnlineOrder,
  normalizeOrderHeader,
  normalizeStoreReceipt,
  normalizeTargetOffer,
  offerPageFrom,
  orderListFrom,
  redeemedCountsFrom,
  savedOffersFrom,
} from './target-normalize.js';

export const TARGET_ID = 'target';
export const TARGET_NAME = 'Target';
export const TARGET_ORIGIN = 'https://www.target.com';
// The page a run opens when the owner has no target.com tab: the Circle offers grid (v2 design
// 5.1), which #43 also needs.
export const TARGET_SESSION_URL = `${TARGET_ORIGIN}/deals/all?facet=tap_to_apply`;

const API_ORIGIN = 'https://api.target.com';
const REDSKY_ORIGIN = 'https://redsky.target.com';
const ORDER_HISTORY_PATH = '/guest_order_aggregations/v1/order_history';
const SAVED_OFFERS_FALLBACK_PATH = '/loyalty_guest_offerlists/v1/external';
const OFFER_GRID_PATH = '/redsky_aggregations/v1/web/get_circle_noncircle_recommended_promotions_v1';
// Where the page's own config names the saved-offer paths (docs/target-api.md); preferred over
// the fallback path above, which is what the capture saw for all three.
const OFFER_LISTS = ['apiPlatform', 'apis', 'loyaltyGuestOfferLists', 'endpointPaths'];
const SAVED_OFFERS_CONFIG_PATH = [...OFFER_LISTS, 'getSavedOffersV1'];
const SAVE_OFFER_CONFIG_PATH = [...OFFER_LISTS, 'postOfferV1'];
const UNSAVE_OFFER_CONFIG_PATH = [...OFFER_LISTS, 'deleteOfferV1'];
const ORDER_PAGE_SIZE = 10;
const MAX_ORDER_PAGES = 100; // a sanity bound on paging: 1,000 orders per kind
const MAX_OFFER_PAGES = 40; // 800 offers at 20 a page; the capture saw 272 over 14 pages
// An offer ID as it may appear in a URL path: what the server accepts, less the dot and colon.
const OFFER_ID = /^[A-Za-z0-9_-]{1,64}$/;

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

// What may ever be saved (v2 design 5.1): active "Coupons to apply" offers, brand coupons and
// category bonuses, that are not saved yet and not auto_applied (lib/steps.js clipTargets). An
// offer of any other program is recorded and never saved.
export const TARGET_CLIP_ALLOWLIST = Object.freeze([PROGRAM_COUPON, PROGRAM_BONUS]);

// The reserve (v2 design 5.3, step 4): slots kept free so a person can still save something by
// hand. The owner's setting (default 5) or 10% of the account's cap, whichever is larger, and
// never more than the cap.
export const TARGET_RESERVE_DEFAULT = 5;
export const TARGET_RESERVE_SHARE = 0.1;
export function targetReserve(slots, reserveSlots = TARGET_RESERVE_DEFAULT) {
  if (!Number.isInteger(slots) || slots <= 0) return 0;
  const own = Number.isInteger(reserveSlots) && reserveSlots >= 0 ? reserveSlots : TARGET_RESERVE_DEFAULT;
  return Math.min(slots, Math.max(own, Math.ceil(slots * TARGET_RESERVE_SHARE)));
}

// The store's own settings, shown on the options page and validated there (lib/settings.js
// vendorSettings and validateSettings, options/options-view.js).
export const TARGET_SETTINGS_FIELDS = Object.freeze([
  Object.freeze({
    key: 'reserveSlots',
    label: 'Reserve slots',
    hint: 'Saved-offer slots to keep free for saving by hand in the Target app. The larger of this and 10% of the account\'s slots is kept free.',
    min: 0,
    max: 1000,
    default: TARGET_RESERVE_DEFAULT,
  }),
]);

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

// req: { url, method, auth, configPath, pathSuffix }. Same-origin-to-the-page fetch with the
// page's cookies. auth 'order' adds x-api-key from services.apiPlatform.apiKey; auth 'loyalty'
// adds x-api-key from services.apiPlatform.circleOfferLoyaltyKeys.loyaltyApiKey and Authorization
// from .loyaltyClientKey; auth 'redsky' adds the `key` query parameter from
// services.redskyAggregations.apiKey (or services.redsky.apiKey) and `visitor_id` from the
// visitorId cookie. The keys and the visitor ID are read here and never returned. With
// configPath, the URL's path is the page config's value at that path under services (when it is
// a string) followed by pathSuffix ('/<offer id>'), else the one in `url`, which already has it.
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
      const suffix = typeof req.pathSuffix === 'string' ? req.pathSuffix : '';
      if (typeof value === 'string' && /^[A-Za-z0-9_\/.-]{1,200}$/.test(value) && /^(\/[A-Za-z0-9_-]{1,64})?$/.test(suffix)) {
        const from = new URL(req.url);
        url = `${from.origin}/${value.replace(/^\/+/, '').replace(/\/+$/, '')}${suffix}${from.search}`;
      }
    }
    if (req.auth === 'redsky') {
      const redsky = services.redskyAggregations || services.redsky || {};
      const key = typeof redsky.apiKey === 'string' && redsky.apiKey !== '' ? redsky.apiKey : null;
      const found = document.cookie.match(/(?:^|;\s*)visitorId=([^;]*)/);
      let visitor = found ? found[1] : '';
      try {
        visitor = decodeURIComponent(visitor);
      } catch {
        // Use it as is.
      }
      if (key === null) return { ok: false, status: 0, error: 'no site keys in the page' };
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(visitor)) return { ok: false, status: 0, error: 'no visitor ID in the page' };
      const withKey = new URL(url);
      withKey.searchParams.set('key', key);
      withKey.searchParams.set('visitor_id', visitor);
      url = withKey.toString();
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

function offerGridUrl(storeId, token) {
  const query = [
    'placement_id=deals_offer_grid_tap',
    `pricing_store_id=${encodeURIComponent(storeId)}`,
    `purchasable_store_ids=${encodeURIComponent(storeId)}`,
    `page=${encodeURIComponent('/deals/all')}`,
    'channel=WEB',
  ];
  if (token) query.push(`page_token=${encodeURIComponent(token)}`);
  return `${REDSKY_ORIGIN}${OFFER_GRID_PATH}?${query.join('&')}`;
}

// The save and unsave request for one offer (see the UNVERIFIED note at the top).
function offerRequest(offerId, storeId, method, configPath) {
  return {
    url: `${API_ORIGIN}${SAVED_OFFERS_FALLBACK_PATH}/${offerId}?location_id=${encodeURIComponent(storeId)}`,
    method,
    auth: 'loyalty',
    configPath,
    pathSuffix: `/${offerId}`,
  };
}

const SETUP_ERRORS = ['no site keys in the page', 'no visitor ID in the page'];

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
  let storeId; // from checkSession (undefined until then); null when no store is picked
  let redeemed = new Map(); // offer ID -> redeemed_count, from checkSession's saved-offers GET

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
      if (SETUP_ERRORS.includes(result.error)) throw new TargetSetupError(result.error);
      throw new TargetHttpError(result.status, result.error);
    }
    return result.json;
  }

  // The pricing store, for the offer grid and the save and unsave calls. Without one the owner has
  // not picked a store on target.com, and nothing is listed or saved (docs/target-api.md).
  async function requireStore() {
    if (storeId === undefined) {
      const page = await exec(pageReadSession, []);
      storeId = page && page.ok && page.storeId ? String(page.storeId) : null;
    }
    if (!storeId || !/^\d{1,10}$/.test(storeId)) {
      throw new TargetSetupError('no Target store is picked on target.com; pick one there first');
    }
    return storeId;
  }

  function offerIdOf(offer) {
    const id = offer && typeof offer.offer_id === 'string' ? offer.offer_id : '';
    if (!OFFER_ID.test(id)) throw new TargetHttpError(0, 'not a Target offer ID');
    return id;
  }

  // One save or unsave, paced by the core. { ok: true } on success; a failure throws a
  // TargetHttpError, a challenge a TargetChallengeError (and no call is made after it).
  async function offerCall(offer, method, configPath) {
    const id = offerIdOf(offer);
    const store = await requireStore();
    await call(offerRequest(id, store, method, configPath), { paced: false });
    return { ok: true };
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
      let json;
      try {
        json = await call({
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
      // Only each saved offer's redeemed_count is kept, for the offer snapshot (listOffers).
      // capacity() reads the slots again after the offer list, just before the save plan, so
      // they are current.
      redeemed = redeemedCountsFrom(json);
      const page = await exec(pageReadSession, []);
      storeId = page && page.ok && page.storeId ? String(page.storeId) : null;
      return { signedIn: true, storeId };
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

    // The "Coupons to apply" grid, every page (1.2 to 2.2 s apart), as normalized offers: active
    // ones only, each once. Saved ones are status 'clipped'. Entries that cannot be normalized
    // are left out and reported through takeWarnings(). Paging stops at the last page, a page
    // with nothing new, or MAX_OFFER_PAGES. An offer the session check's saved-offers list names
    // with a redeemed_count carries it (the server's "not used up" rule).
    async listOffers() {
      const store = await requireStore();
      const offers = [];
      const seen = new Set(); // every raw ID on any page so far, active or not
      let token = null;
      for (let page = 1; page <= MAX_OFFER_PAGES; page += 1) {
        const json = await call({ url: offerGridUrl(store, token), method: 'GET', auth: 'redsky' });
        const { offers: raw, nextToken } = offerPageFrom(json);
        let fresh = 0;
        raw.forEach((entry, index) => {
          const rawId = entry && (typeof entry.id === 'string' || typeof entry.id === 'number') ? String(entry.id) : null;
          if (rawId !== null && seen.has(rawId)) return;
          if (rawId !== null) {
            seen.add(rawId);
            fresh += 1;
          }
          try {
            const offer = normalizeTargetOffer(entry, { timeZone });
            if (offer === null) return;
            // Uses spent, only for an offer the saved-offers list names; grid-only offers carry none.
            if (redeemed.has(offer.offer_id)) offer.redeemed_count = redeemed.get(offer.offer_id);
            offers.push(offer);
          } catch (err) {
            if (!(err instanceof NormalizeError)) throw err;
            warnings.push(`offer ${index + 1} on page ${page}: ${err.message}`);
          }
        });
        // The last page, or a page with nothing new (a token that loops).
        if (nextToken === null || nextToken === token || fresh === 0) break;
        token = nextToken;
      }
      return offers;
    },

    // { slots, filled, saved }: the account's saved-offer cap and slots in use, from
    // user_meta_data (never a hard-coded 75), and the IDs of every offer saved now, by anyone.
    // One saved-offers GET, paced like a list call. slots is null when the response gives none.
    async capacity() {
      const json = await call({
        url: `${API_ORIGIN}${SAVED_OFFERS_FALLBACK_PATH}`,
        method: 'GET',
        auth: 'loyalty',
        configPath: SAVED_OFFERS_CONFIG_PATH,
      });
      return savedOffersFrom(json);
    },

    // Save one offer. Called by the core only for an offer in the server's plan `save` list that
    // is on this store's allowlist and unsaved in this run's offer list.
    async clip(offer) {
      return offerCall(offer, 'POST', SAVE_OFFER_CONFIG_PATH);
    },

    // Unsave one offer. Called by the core only for an ID the server's plan put in `unsave` (the
    // server only names offers the extension saved itself) that is saved right now. Never for
    // anything else: a person's own saves stay.
    async unclip(offer) {
      return offerCall(offer, 'DELETE', UNSAVE_OFFER_CONFIG_PATH);
    },

    // The reserve to send with the save plan request, from the owner's setting.
    reserve(slots, options = {}) {
      return targetReserve(slots, options.reserveSlots);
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
  hasCapacity: true, // a saved-offer cap: saving follows the server's save plan (v2 design 5.3)
  settingsFields: TARGET_SETTINGS_FIELDS,
  createAdapter: (options) => createTargetAdapter(options),
});
