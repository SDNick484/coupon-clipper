// Pure functions that turn AppCard's (Lunardi's) raw offers and receipts into the payload shapes
// in docs/api.md "## Ingest". AppCard's raw payload is dropped here and never stored or forwarded.
// Each output field is built from named input fields only, so nothing else in a response (the
// customer ID, phone number, branch ID, or any token) can reach the server.
//
// OFFERS use the field names captured on 2026-12-02 (docs/appcard-api.md "Offers"). The server
// reads savings out of value_text (scoring.parse_value), so `title` ("SAVE $1.00") is sent as
// value_text, and `saveValue` (cents, as a string) is the fallback when a title is missing.
//
// RECEIPTS: the receipt JSON was never captured, only the rendered page (docs/appcard-api.md
// "Receipts"). The receipt code below reads the shape that page implies, with the likeliest
// names, and is UNVERIFIED until the owner's session records the real JSON. Anything it cannot
// read is left out or refused (NormalizeError), never guessed.

import {
  NormalizeError,
  cleanCode,
  cleanId,
  cleanText,
  normalizeDate,
  normalizeDisplayDate,
  normalizeTime,
  parseBool,
  parseCents,
  parseCount,
  parseQuantity,
  pick,
} from './safeway-normalize.js';

export const LUNARDIS_PROGRAM = 'appcard';
export const MAX_OFFER_UPCS = 1000; // the server's upc_list limit
export const MAX_OFFER_NAME = 300;
export const MAX_OFFER_DESCRIPTION = 2000;
export const MAX_LINE_ITEMS = 500;

// AppCard's local date-times ("2026-12-31T23:59:59", no zone) become the UTC timestamps the
// server wants, read in the browser's own time zone, as the owner sees them. A date with no
// time is the start of that day, or the end of it for an expiry.
export function localTimestamp(value, { endOfDay = false } = {}) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const dateOnly = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  let date;
  if (dateOnly) {
    const [, y, m, d] = dateOnly.map(Number);
    date = endOfDay ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d, 0, 0, 0, 0);
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(text)) {
    date = new Date(text); // no zone means local time, as ECMAScript defines it
  } else {
    return null;
  }
  if (Number.isNaN(date.getTime())) return null;
  const year = date.getUTCFullYear();
  return year >= 2000 && year <= 2099 ? date.toISOString() : null;
}

// saveValue is cents as a string ("100"). Anything else is null.
function saveValueCents(value) {
  const number = typeof value === 'string' && /^\d{1,8}$/.test(value.trim()) ? Number(value) : value;
  return Number.isInteger(number) && number >= 0 && number <= 10_000_000 ? number : null;
}

function upcsFrom(value, warnings, offerId) {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set();
  for (const entry of value) {
    const upc = cleanId(entry);
    if (upc !== null) seen.add(upc);
  }
  const upcs = [...seen];
  if (upcs.length > MAX_OFFER_UPCS) {
    warnings.push(`offer ${offerId}: ${upcs.length} UPCs, only the first ${MAX_OFFER_UPCS} were kept`);
    return upcs.slice(0, MAX_OFFER_UPCS);
  }
  return upcs;
}

function categoryOf(raw) {
  const first = Array.isArray(raw.categories) ? raw.categories[0] : undefined;
  const text = pick(raw, 'category') ?? (typeof first === 'string' ? first : undefined);
  return typeof text === 'object' ? null : cleanText(text, 100);
}

// One raw offer to the server's offer shape. Throws NormalizeError when it has no usable ID.
// `clipped` forces status 'clipped' (the offers/clipped list). `warnings` collects notes.
export function normalizeOffer(raw, { clipped = false, warnings = [] } = {}) {
  const offer_id = cleanId(pick(raw, 'offerId'));
  if (offer_id === null) throw new NormalizeError('offer has no usable id');
  const offer = {
    offer_id,
    program: LUNARDIS_PROGRAM,
    status: clipped || parseBool(pick(raw, 'activated')) ? 'clipped' : 'unclipped',
  };
  // The type is what the clip allowlist keys on. A missing or odd one is left out: the server
  // then records the offer with clip_eligible 0, and the extension never clips it.
  const type = cleanCode(pick(raw, 'offerType'));
  if (type !== null) offer.program_type = type;

  const brand = cleanText(pick(raw, 'brand'), MAX_OFFER_NAME);
  const cents = saveValueCents(pick(raw, 'saveValue'));
  const title = cleanText(pick(raw, 'title'), 200);
  const valueText = title ?? (cents !== null && cents > 0 ? `$${(cents / 100).toFixed(2)} off` : null);
  if (valueText !== null) offer.value_text = valueText;
  // AppCard offers have no product name, only a brand and a title; the brand names the offer.
  if (brand !== null) {
    offer.name = brand;
    offer.brand = brand;
  }
  const details = cleanText(pick(raw, 'details'), MAX_OFFER_DESCRIPTION);
  if (details !== null) offer.description = details;
  const category = categoryOf(raw);
  if (category !== null) offer.category = category;

  const starts = localTimestamp(pick(raw, 'effectiveDate', 'clipStartDate'));
  if (starts !== null) offer.starts_at = starts;
  const ends = localTimestamp(pick(raw, 'expireDate'), { endOfDay: true });
  if (ends !== null) offer.ends_at = ends;
  const limit = parseCount(pick(raw, 'redemptionLimitPerTransaction'));
  if (limit !== null) offer.redemption_limit = limit;
  const upcs = upcsFrom(raw && raw.upcList, warnings, offer_id);
  if (upcs !== undefined) offer.upc_list = upcs;
  return offer;
}

// An offers response ({ offers: [...], categories: [...] }) to { offers, warnings }. Offers that
// cannot be normalized are left out and described in warnings; a repeated ID keeps the first.
export function normalizeOfferList(json, { clipped = false } = {}) {
  const list = json && typeof json === 'object' ? json.offers : undefined;
  if (!Array.isArray(list)) throw new NormalizeError('unrecognized offer list response');
  const offers = [];
  const warnings = [];
  const seen = new Set();
  for (const raw of list) {
    try {
      const offer = normalizeOffer(raw, { clipped, warnings });
      if (seen.has(offer.offer_id)) continue;
      seen.add(offer.offer_id);
      offers.push(offer);
    } catch (err) {
      if (!(err instanceof NormalizeError)) throw err;
      warnings.push(err.message);
    }
  }
  return { offers, warnings };
}

// The full gallery and the clipped list as one snapshot. An offer in both is clipped. The
// server expires any stored offer missing from a snapshot, so a clipped offer must not be lost
// if the gallery call leaves it out.
export function mergeOfferLists(gallery, clipped) {
  const byId = new Map(gallery.map((offer) => [offer.offer_id, offer]));
  for (const offer of clipped) {
    const known = byId.get(offer.offer_id);
    byId.set(offer.offer_id, known ? { ...known, status: 'clipped' } : offer);
  }
  return [...byId.values()];
}

// ---- Receipts (UNVERIFIED shape, see the header) ------------------------------------------

function receiptBody(json) {
  if (!json || typeof json !== 'object') return null;
  const inner = json.receipt && typeof json.receipt === 'object' ? json.receipt : json;
  return inner && typeof inner === 'object' && !Array.isArray(inner) ? inner : null;
}

function receiptDateTime(raw) {
  const stamp = pick(raw, 'dateTime', 'date', 'transactionDate', 'visitDate');
  if (typeof stamp !== 'string') return { date: null, time: null };
  const iso = stamp.trim().match(/^(\d{4}-\d{2}-\d{2})(?:[T\s](\d{2}:\d{2}))?/);
  if (iso) return { date: normalizeDate(iso[1]), time: iso[2] ? normalizeTime(iso[2]) : null };
  return { date: normalizeDate(stamp) ?? normalizeDisplayDate(stamp), time: null };
}

// One line: quantity, description, and price, as the rendered receipt shows them. AppCard lines
// carry no UPC on the rendered page, so `upc` is sent only when the JSON has one; the server
// keys a line without one by its normalized name.
export function normalizeLineItem(raw, index) {
  const label = `line ${index + 1}`;
  const name = cleanText(pick(raw, 'description', 'name', 'itemDescription'), 200);
  if (name === null) throw new NormalizeError(`${label}: no description`);
  const quantity = parseQuantity(pick(raw, 'quantity', 'qty') ?? 1);
  if (quantity === null) throw new NormalizeError(`${label}: invalid quantity`);
  const item = { name, quantity, weight_item: !Number.isInteger(quantity) };
  const upc = cleanId(pick(raw, 'upc'));
  if (upc !== null) item.upc = upc;
  const total = parseCents(pick(raw, 'price', 'amount'));
  if (total !== null) {
    item.regular_total_cents = total;
    if (Number.isInteger(quantity) && quantity > 0) item.regular_price_cents = Math.round(total / quantity);
  }
  return item;
}

// A receipt response to the shape POST /api/v1/receipts takes. `header` is the normalized list
// entry for the same receipt, if any.
export function normalizeReceiptDetail(json, header = {}) {
  const raw = receiptBody(json);
  const label = header.receipt_id ? `receipt ${header.receipt_id}: ` : '';
  if (!raw) throw new NormalizeError(`${label}unrecognized receipt response`);
  const own = cleanId(pick(raw, 'receiptId', 'id', '_id'));
  if (header.receipt_id && own && own !== header.receipt_id) {
    throw new NormalizeError(`${label}the response is for another receipt`);
  }
  const receipt_id = own ?? header.receipt_id ?? null;
  if (receipt_id === null) throw new NormalizeError('receipt has no usable id');
  const { date, time } = receiptDateTime(raw);
  const purchase_date = date ?? header.purchase_date ?? null;
  if (purchase_date === null) throw new NormalizeError(`receipt ${receipt_id}: missing or invalid date`);
  const rows = pick(raw, 'items', 'lineItems', 'lines');
  if (!Array.isArray(rows)) throw new NormalizeError(`receipt ${receipt_id}: no line items in the response`);
  if (rows.length > MAX_LINE_ITEMS) throw new NormalizeError(`receipt ${receipt_id}: more than ${MAX_LINE_ITEMS} line items`);

  let line_items;
  try {
    line_items = rows.map((row, i) => normalizeLineItem(row, i));
  } catch (err) {
    if (err instanceof NormalizeError) throw new NormalizeError(`receipt ${receipt_id}: ${err.message}`);
    throw err;
  }
  const receipt = { receipt_id, purchase_date, line_items, item_count: line_items.length };
  const purchase_time = time ?? header.purchase_time ?? null;
  if (purchase_time !== null) receipt.purchase_time = purchase_time;
  const store = cleanId(pick(raw, 'storeId'));
  if (store !== null) receipt.store_id = store;
  const total = parseCents(pick(raw, 'total', 'finalTotal'));
  if (total !== null) receipt.final_total_cents = total;
  const tax = parseCents(pick(raw, 'tax', 'taxAmount'));
  if (tax !== null) receipt.tax_cents = tax;
  return receipt;
}
