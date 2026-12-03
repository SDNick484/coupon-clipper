// Pure functions that turn Target's order history, offer grid, and saved-offer responses into the
// payload shapes in docs/api.md "## Ingest" (docs/target-api.md "Purchase history", "Offers",
// and "Saved offers"). Target's raw payload is dropped here and never stored or forwarded.
//
// Each output field is built from named input fields only, so nothing else in a response can
// reach the server. That is the privacy rule for this store: the guest ID, the `addresses` and
// `payments` blocks (name, street address, card type and digits), tokens, and every field not
// named below are never read into the output. accountId() is the one place a guest ID is read,
// and only the core hashes it (lib/fingerprint.js).
//
// UNVERIFIED against a live response (docs/target-api.md says what was captured): the placement
// of `guest_id`, the online order number's field name, the time zone of `placed_date`, and the
// sign of `summary.total_adjustments`. For offers: whether `expiration_date` is the last day the
// offer can be used (it is read as such), and the saved-offer entries' field names beyond
// `offer_id`. The fixtures under test/fixtures/target-*.json follow the captured shapes with
// synthetic values.

import {
  MAX_LINE_ITEMS,
  MAX_OFFER_DESCRIPTION,
  MAX_OFFER_NAME,
  NormalizeError,
  UNNAMED_ITEM,
  cleanId,
  cleanText,
  epochToIso,
  normalizeDate,
  normalizeTime,
  parseCents,
  parseQuantity,
  pick,
} from './safeway-normalize.js';

export { NormalizeError };

// Online orders share the vendor's receipt ID space with store receipts, so theirs carry a
// prefix. It also keeps an online order number from ever colliding with a store receipt ID.
export const ONLINE_PREFIX = 'online-';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

// Target's product descriptions arrive HTML-escaped ("Tom &amp; Jerry", "&#8482;"). Decoded once,
// for the named entities above and numeric ones; anything else is left as it came.
export function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : Number(body.slice(1));
      return Number.isInteger(code) && code > 31 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named === undefined ? whole : named;
  });
}

// ---- Dates ---------------------------------------------------------------------------

// Local date and time in a time zone (an IANA name, or undefined for this machine's), as the
// server's store-local `YYYY-MM-DD` and `HH:MM`.
function localParts(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (type) => parts.find((p) => p.type === type).value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}

// `placed_date` to { date, time }. The server wants store-local values, so:
//   - "2026-11-20", "2026-11-20T18:57:00", or one with an offset ("...-08:00"): the digits as
//     written are the local wall clock, and are read as written (no conversion);
//   - one ending in Z is UTC, and is converted to `timeZone` (default: this machine's zone, which
//     for the owner's own Chrome is the store's region). Without that, an evening purchase
//     would land on the next day.
// A date-only value has no time. Anything else is { date: null, time: null }.
export function parsePlacedDate(value, { timeZone } = {}) {
  if (typeof value !== 'string') return { date: null, time: null };
  const text = value.trim();
  const zulu = text.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?Z$/);
  if (zulu) {
    const ms = Date.parse(`${zulu[1]}T${zulu[2]}:00Z`);
    if (Number.isNaN(ms)) return { date: null, time: null };
    try {
      return localParts(ms, timeZone);
    } catch {
      return { date: null, time: null };
    }
  }
  const dated = text.match(/^(\d{4}-\d{2}-\d{2})(?:[T\s](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(?:[+-]\d{2}:?\d{2})?)?$/);
  if (!dated) return { date: null, time: null };
  return { date: normalizeDate(dated[1]), time: dated[2] ? normalizeTime(dated[2]) : null };
}

// ---- Money ---------------------------------------------------------------------------

function centsTimes(cents, quantity) {
  if (cents === null || cents === undefined || quantity === null) return null;
  const total = Math.round(cents * quantity);
  return Math.abs(total) <= 10_000_000 ? total : null;
}

// ---- Lines ---------------------------------------------------------------------------

// A line type other than a regular item (a bag fee, a return, a donation) is not a product the
// household bought; it is left out. A missing type counts as a regular item.
function isRegularItem(rawLine) {
  const type = pick(rawLine, 'line_type');
  return type === undefined || String(type).toUpperCase() === 'REGULARITEM';
}

// One entry of an order's order_lines[]. withPrices: the store receipt detail has unit_price and
// list_price; the order list's lines do not (docs/target-api.md), so online orders have none.
// Returns null for a line that is not a product, and throws NormalizeError for one that is
// broken.
export function normalizeLine(rawLine, index, { withPrices }) {
  const label = `line ${index + 1}`;
  if (!isObject(rawLine)) throw new NormalizeError(`${label}: not an object`);
  if (!isRegularItem(rawLine)) return null;
  const raw = rawLine.item;
  if (!isObject(raw)) throw new NormalizeError(`${label}: no item`);
  const quantity = parseQuantity(pick(rawLine, 'quantity', 'original_quantity'));
  if (quantity === null) throw new NormalizeError(`${label}: missing or invalid quantity`);
  if (quantity === 0) return null; // cancelled or removed
  const description = cleanText(pick(raw, 'description'), 1000);
  const item = {};
  const tcin = cleanId(pick(raw, 'tcin'));
  if (tcin !== null) item.tcin = tcin;
  const dpci = cleanId(pick(raw, 'dpci'));
  if (dpci !== null) item.dpci = dpci;
  item.name = (description !== null && cleanText(decodeEntities(description), 200)) || UNNAMED_ITEM;
  item.quantity = quantity;
  item.weight_item = false;
  // Department (v2 design 6.2): product_type_name first, then merchandise_type_name.
  const classification = isObject(raw.product_classification) ? raw.product_classification : {};
  const department = cleanText(pick(classification, 'product_type_name', 'merchandise_type_name'), 100);
  if (department !== null) item.department = department;
  if (withPrices) {
    // list_price is the shelf price, unit_price what one unit was charged (before receipt-level
    // adjustments). A discount is recorded only when they differ.
    const regular = parseCents(pick(raw, 'list_price'));
    const paid = parseCents(pick(raw, 'unit_price'));
    if (regular !== null) {
      item.regular_price_cents = regular;
      item.regular_total_cents = centsTimes(regular, quantity);
    }
    if (paid !== null) {
      item.reduced_price_cents = paid;
      item.reduced_total_cents = centsTimes(paid, quantity);
    }
    if (regular !== null && paid !== null && regular > paid) {
      item.discount_cents = regular - paid;
      item.discount_total_cents = centsTimes(regular - paid, quantity);
    }
    for (const key of Object.keys(item)) if (item[key] === null) delete item[key];
  }
  return item;
}

function normalizeLines(rawLines, label, options) {
  const lines = [];
  rawLines.forEach((raw, index) => {
    try {
      const line = normalizeLine(raw, index, options);
      if (line !== null) lines.push(line);
    } catch (err) {
      if (err instanceof NormalizeError) throw new NormalizeError(`${label}: ${err.message}`);
      throw err;
    }
  });
  if (lines.length > MAX_LINE_ITEMS) throw new NormalizeError(`${label}: more than ${MAX_LINE_ITEMS} line items`);
  return lines;
}

function itemCountOf(lines) {
  const total = lines.reduce((sum, line) => sum + line.quantity, 0);
  return Number.isInteger(total) && total <= 100_000 ? total : lines.length;
}

// ---- Receipt headers and details -------------------------------------------------------

// A receipt ID from a raw order: the store receipt ID, or for an online order its order number
// with ONLINE_PREFIX.
function receiptIdOf(raw, kind) {
  if (kind === 'online') {
    const number = cleanId(pick(raw, 'order_number', 'order_id'));
    return number === null ? null : cleanId(`${ONLINE_PREFIX}${number}`);
  }
  return cleanId(pick(raw, 'store_receipt_id'));
}

// The header fields an order or its detail gives. Missing or unusable fields are left out.
function readHeaderFields(raw, kind, options) {
  const header = {};
  const receipt_id = receiptIdOf(raw, kind);
  if (receipt_id !== null) header.receipt_id = receipt_id;
  const { date, time } = parsePlacedDate(pick(raw, 'placed_date'), options);
  if (date !== null) header.purchase_date = date;
  if (time !== null) header.purchase_time = time;
  const store_id = cleanId(pick(raw, 'store_id'));
  if (store_id !== null && kind !== 'online') header.store_id = store_id;
  const summary = isObject(raw.summary) ? raw.summary : {};
  const final = parseCents(pick(summary, 'grand_total'));
  if (final !== null) header.final_total_cents = final;
  return header;
}

function requireIdAndDate(header, what) {
  if (!header.receipt_id) throw new NormalizeError(`${what} has no usable id`);
  if (!header.purchase_date) throw new NormalizeError(`${what} ${header.receipt_id}: missing or invalid date`);
  return header;
}

// What the order list gives for one store order (kind 'store') or online order ('online'). Throws
// NormalizeError when the receipt ID or the date is missing, because the server requires both.
export function normalizeOrderHeader(raw, kind = 'store', options = {}) {
  if (!isObject(raw)) throw new NormalizeError('order is not an object');
  return requireIdAndDate(readHeaderFields(raw, kind, options), 'order');
}

// A store receipt in the shape POST /api/v1/receipts takes. `json` is the response of
// post_orders/v1/orders/<id>/store; `header` is the normalized list entry for the same order.
// `addresses`, `payments`, and everything not named here are dropped.
export function normalizeStoreReceipt(json, header = {}, options = {}) {
  const id = header.receipt_id || 'unknown';
  if (!isObject(json) || !Array.isArray(json.packages)) {
    throw new NormalizeError(`receipt ${id}: unrecognized receipt detail response`);
  }
  const own = readHeaderFields(json, 'store', options);
  if (header.receipt_id && own.receipt_id && own.receipt_id !== header.receipt_id) {
    throw new NormalizeError(`receipt ${header.receipt_id}: the response is for another receipt`);
  }
  const merged = requireIdAndDate({ ...header, ...own }, 'receipt');
  const rawLines = json.packages.flatMap((pkg) => (isObject(pkg) && Array.isArray(pkg.order_lines) ? pkg.order_lines : []));
  const line_items = normalizeLines(rawLines, `receipt ${merged.receipt_id}`, { withPrices: true });
  const receipt = { ...merged, item_count: itemCountOf(line_items) };
  const summary = isObject(json.summary) ? json.summary : {};
  const regular = parseCents(pick(summary, 'total_product_price'));
  if (regular !== null) receipt.regular_total_cents = regular;
  const tax = parseCents(pick(summary, 'total_taxes'));
  if (tax !== null) receipt.tax_cents = tax;
  // total_adjustments is Target's markdowns and promotions. Its sign was not captured, so the
  // magnitude is kept as the receipt's discount total (docs/target-api.md).
  const adjustments = parseCents(pick(summary, 'total_adjustments'));
  if (adjustments !== null && adjustments !== 0) receipt.discount_total_cents = Math.abs(adjustments);
  return { ...receipt, line_items };
}

// An online order, entirely from its order list entry: the detail call was not captured, so
// its lines have a TCIN, a name, and a quantity but no prices (v2 design 10, builder's call;
// see docs/target-api.md). Returns null for an order with no lines left (all cancelled).
export function normalizeOnlineOrder(raw, options = {}) {
  const header = normalizeOrderHeader(raw, 'online', options);
  const rawLines = Array.isArray(raw.order_lines) ? raw.order_lines : null;
  if (rawLines === null) throw new NormalizeError(`order ${header.receipt_id}: no order lines in the response`);
  const line_items = normalizeLines(rawLines, `order ${header.receipt_id}`, { withPrices: false });
  if (line_items.length === 0) return null;
  return { ...header, item_count: itemCountOf(line_items), line_items };
}

// The order list response: { total_orders, total_pages, orders: [...] }. Anything else is refused.
export function orderListFrom(json) {
  if (isObject(json) && Array.isArray(json.orders)) {
    const pages = Number.isInteger(json.total_pages) && json.total_pages >= 0 ? json.total_pages : null;
    return { orders: json.orders, totalPages: pages };
  }
  throw new NormalizeError('unrecognized order list response');
}

// The account's own ID, from an order history response: `guest_id`, wherever the response puts
// it (top level or on an order; a short bounded search finds it). Returned as a string or null.
// It is used only to compute the account fingerprint (lib/fingerprint.js) and never leaves the
// extension.
export function guestIdFrom(json) {
  const queue = [{ value: json, depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < 200) {
    const { value, depth } = queue.shift();
    visited += 1;
    if (!isObject(value) && !Array.isArray(value)) continue;
    if (isObject(value) && typeof value.guest_id === 'string' && value.guest_id.trim() !== '') {
      return value.guest_id.trim();
    }
    if (depth >= 3) continue;
    for (const child of Array.isArray(value) ? value.slice(0, 3) : Object.values(value)) {
      queue.push({ value: child, depth: depth + 1 });
    }
  }
  return null;
}

// ---- Offers ("Coupons to apply", docs/target-api.md "Offers") -----------------------------

// The offer programs (v2 design 5.1 and the server's allowlist in docs/api.md): "Coupon:" offers
// are brand coupons and "Bonus:" offers are category spend offers. An offer that says neither
// is recorded as circle_other, which no allowlist names, so it is never saved.
export const PROGRAM_COUPON = 'circle_coupon';
export const PROGRAM_BONUS = 'circle_bonus';
export const PROGRAM_OTHER = 'circle_other';

function programOf(raw) {
  const message = isObject(raw.message) ? raw.message : {};
  for (const value of [pick(message, 'short_description'), pick(raw, 'title')]) {
    if (typeof value !== 'string') continue;
    if (/^\s*coupon\s*:/i.test(value)) return PROGRAM_COUPON;
    if (/^\s*bonus\s*:/i.test(value)) return PROGRAM_BONUS;
  }
  return PROGRAM_OTHER;
}

// "$15 off when you spend $50 on Homecare items" to 5000: the spend threshold of a bonus offer,
// from the description, then the value, title, and subtitle. Null when none names one.
export function minPurchaseCents(raw) {
  for (const value of [pick(raw, 'offer_description'), pick(raw, 'value'), pick(raw, 'title'), pick(raw, 'subtitle')]) {
    if (typeof value !== 'string') continue;
    const found = value.match(/\bspend\s+(?:at\s+least\s+)?\$\s?(\d{1,6}(?:,\d{3})*(?:\.\d{1,2})?)/i);
    if (found) {
      const cents = parseCents(found[1]);
      if (cents !== null && cents > 0) return cents;
    }
  }
  return null;
}

// The UTC offset of `timeZone` at instant `ms`, in milliseconds (undefined: this machine's zone).
function zoneOffsetMs(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(ms / 1000) * 1000;
}

// "2026-12-09" to the last second of that day in `timeZone`, as UTC ISO ending in Z, or null.
// Target shows the date as the offer's last day, so the offer stays current all that day.
export function endOfDayIso(value, timeZone) {
  if (typeof value !== 'string') return null;
  const found = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!found || normalizeDate(found[0]) === null) return null;
  const wall = Date.UTC(Number(found[1]), Number(found[2]) - 1, Number(found[3]), 23, 59, 59);
  try {
    let ms = wall - zoneOffsetMs(wall, timeZone);
    ms = wall - zoneOffsetMs(ms, timeZone); // once more, for a day with a clock change
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

function intIn(value, min, max) {
  const number = typeof value === 'string' && /^\d{1,9}$/.test(value.trim()) ? Number(value) : value;
  return Number.isInteger(number) && number >= min && number <= max ? number : null;
}

// One `circle_offer` from the grid to the POST /api/v1/offers shape. Returns null for an offer
// that is not active (the grid's own word; anything else is not current), and throws
// NormalizeError for one with no usable ID. Only the fields named here are read.
export function normalizeTargetOffer(raw, { timeZone } = {}) {
  if (!isObject(raw)) throw new NormalizeError('offer is not an object');
  const offer_id = cleanId(pick(raw, 'id'));
  if (offer_id === null) throw new NormalizeError('offer has no usable id');
  const status = pick(raw, 'offer_status');
  if (typeof status !== 'string' || status.trim().toLowerCase() !== 'active') return null;

  const offer = { offer_id, program: programOf(raw), status: raw.added === true ? 'clipped' : 'unclipped' };
  const texts = [
    ['name', pick(raw, 'title'), MAX_OFFER_NAME],
    ['description', pick(raw, 'offer_description'), MAX_OFFER_DESCRIPTION],
    ['value_text', pick(raw, 'value'), 200],
  ];
  for (const [field, value, max] of texts) {
    const text = typeof value === 'string' ? cleanText(decodeEntities(value), max) : null;
    if (text !== null) offer[field] = text;
  }
  const minimum = minPurchaseCents(raw);
  if (minimum !== null) offer.min_purchase_cents = minimum;
  const ends = endOfDayIso(pick(raw, 'expiration_date'), timeZone) ?? epochSecondsIso(pick(raw, 'expiration_time'));
  if (ends !== null) offer.ends_at = ends;
  for (const field of ['is_storewide', 'auto_applied']) {
    if (typeof raw[field] === 'boolean') offer[field] = raw[field];
  }
  const limit = intIn(pick(raw, 'redemption_limit'), 0, 1_000_000);
  if (limit !== null) offer.redemption_limit = limit;
  return offer;
}

function epochSecondsIso(value) {
  const seconds = intIn(value, 1, 9_999_999_999);
  return seconds === null ? null : epochToIso(seconds * 1000);
}

// One page of the offer grid: { offers (the raw circle_offer objects), nextToken, total }.
// Anything else is refused.
export function offerPageFrom(json) {
  const data = isObject(json) && isObject(json.data) ? json.data : null;
  const deals = data && isObject(data.recommended_deals) ? data.recommended_deals : null;
  if (!deals || !Array.isArray(deals.deals)) throw new NormalizeError('unrecognized offer list response');
  const pagination = isObject(deals.pagination) ? deals.pagination : {};
  const token = pagination.next_token;
  return {
    offers: deals.deals.map((deal) => (isObject(deal) ? deal.circle_offer : undefined)),
    nextToken: typeof token === 'string' && token !== '' && token.length <= 2000 ? token : null,
    total: intIn(pagination.estimated_total_rec_count, 0, 100_000),
  };
}

// ---- Saved offers and the slot cap (docs/target-api.md "Saved offers") ------------------

// The saved-offers GET to { slots, filled, saved }: the account's own cap
// (`user_meta_data.total_earned_slots`, never a hard-coded 75), the slots in use, and the IDs of
// the offers saved now, by anyone. `slots` is null when the response gives no cap. Only the
// offer IDs and the two counts are read; nothing else in the response leaves this function.
export function savedOffersFrom(json) {
  const first = Array.isArray(json) ? json[0] : json;
  if (!isObject(first)) throw new NormalizeError('unrecognized saved offers response');
  const meta = isObject(first.user_meta_data) ? first.user_meta_data : {};
  const entries = Array.isArray(first.offers) ? first.offers : [];
  const saved = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!isObject(entry) || entry.added === false) continue;
    const id = cleanId(pick(entry, 'offer_id', 'id'));
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    saved.push(id);
  }
  const slots = intIn(meta.total_earned_slots, 0, 1_000_000);
  const filled = intIn(meta.total_filled_slots, 0, 1_000_000);
  return { slots, filled: filled ?? saved.length, saved };
}

// The saved-offers GET to a Map of offer ID to `redeemed_count` (uses already spent), for the
// offers it lists with a usable count. The offer snapshot sends it so the server's save plan can
// tell a used-up offer from one a person removed (docs/api.md "POST /api/v1/save-plan"). Only
// IDs and counts are read. An unrecognized response gives an empty Map, never an error: the
// count is an extra, and the session check that fetches it must not fail over it.
export function redeemedCountsFrom(json) {
  const counts = new Map();
  const first = Array.isArray(json) ? json[0] : json;
  if (!isObject(first) || !Array.isArray(first.offers)) return counts;
  for (const entry of first.offers) {
    if (!isObject(entry)) continue;
    const id = cleanId(pick(entry, 'offer_id', 'id'));
    const count = intIn(entry.redeemed_count, 0, 1_000_000);
    if (id !== null && count !== null && !counts.has(id)) counts.set(id, count);
  }
  return counts;
}
