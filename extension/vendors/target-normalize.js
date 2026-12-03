// Pure functions that turn Target's order history responses into the payload shapes in
// docs/api.md "## Ingest" (docs/target-api.md "Purchase history"). Target's raw payload is
// dropped here and never stored or forwarded.
//
// Each output field is built from named input fields only, so nothing else in a response can
// reach the server. That is the privacy rule for this store: the guest ID, the `addresses` and
// `payments` blocks (name, street address, card type and digits), tokens, and every field not
// named below are never read into the output. accountId() is the one place a guest ID is read,
// and only the core hashes it (lib/fingerprint.js).
//
// UNVERIFIED against a live response (docs/target-api.md says what was captured): the placement
// of `guest_id`, the online order number's field name, the time zone of `placed_date`, and the
// sign of `summary.total_adjustments`. The fixtures under test/fixtures/target-*.json follow the
// captured shapes with synthetic values.
//
// A place for #43 (saving offers): the offer and saved-offer normalizers go at the bottom of
// this file, after the receipt section, and reuse the helpers imported here.

import {
  MAX_LINE_ITEMS,
  NormalizeError,
  UNNAMED_ITEM,
  cleanId,
  cleanText,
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
