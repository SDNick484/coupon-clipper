// Pure functions that turn AppCard's (Lunardi's) raw offers and receipts into the payload shapes
// in docs/api.md "## Ingest". AppCard's raw payload is dropped here and never stored or forwarded.
// Each output field is built from named input fields only, so nothing else in a response (the
// customer ID, phone number, branch ID, or any token) can reach the server.
//
// OFFERS use the field names captured on 2026-12-02 (docs/appcard-api.md "Offers"). The server
// reads savings out of value_text (scoring.parse_value), so `title` ("SAVE $1.00") is sent as
// value_text, and `saveValue` (cents, as a string) is the fallback when a title is missing.
//
// RECEIPTS use the shapes captured live (docs/appcard-api.md "Receipts"). The detail response
// also holds the store's address and the payment tenders; this module reads only the named
// fields below, so those, the customer, and the tokens cannot reach the server.

import {
  NormalizeError,
  cleanCode,
  cleanId,
  cleanText,
  normalizeDate,
  parseBool,
  parseCents,
  parseCount,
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

// ---- Receipts (docs/appcard-api.md "Receipts") ---------------------------------------------

function isoDate(year, month, day) {
  const text = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return Number.isInteger(year) && Number.isInteger(month) && Number.isInteger(day) ? normalizeDate(text) : null;
}

// The ordersCount response ({ years: [{ year, months: [{ month, visits }] }] }) to the months
// that have visits, newest first: [{ year, month }].
export function normalizeOrdersCount(json) {
  const years = json && typeof json === 'object' ? json.years : undefined;
  if (!Array.isArray(years)) throw new NormalizeError('unrecognized receipt count response');
  const months = [];
  for (const entry of years) {
    if (!entry || !Array.isArray(entry.months)) throw new NormalizeError('unrecognized receipt count response');
    for (const m of entry.months) {
      const visits = parseCount(m && m.visits);
      if (Number.isInteger(entry.year) && m && Number.isInteger(m.month) && m.month >= 1 && m.month <= 12 && visits > 0) {
        months.push({ year: entry.year, month: m.month });
      }
    }
  }
  return months.sort((a, b) => b.year - a.year || b.month - a.month);
}

// One list entry ({ day, id, totalAmount, tax, ... }) to a receipt header: the ID, the date, and
// the totals the list gives. `month` is { year, month } from the request that returned it. Throws
// NormalizeError when the ID or the date is unusable, because the server requires both.
export function normalizeReceiptHeader(raw, month) {
  const receipt_id = cleanId(pick(raw, 'id'));
  if (receipt_id === null) throw new NormalizeError('receipt list entry has no usable id');
  const purchase_date = isoDate(month.year, month.month, pick(raw, 'day'));
  if (purchase_date === null) throw new NormalizeError(`receipt ${receipt_id}: missing or invalid date`);
  const header = { receipt_id, purchase_date };
  const total = parseCents(pick(raw, 'totalAmount'));
  if (total !== null) header.final_total_cents = total;
  const tax = parseCents(pick(raw, 'tax'));
  if (tax !== null) header.tax_cents = tax;
  return header;
}

// An orders-for-a-month response ({ year, month, receipts: [...] }) to { headers, warnings }.
export function normalizeOrdersMonth(json, month) {
  const list = json && typeof json === 'object' ? json.receipts : undefined;
  if (!Array.isArray(list)) throw new NormalizeError(`unrecognized receipt list response for ${month.year}-${month.month}`);
  const headers = [];
  const warnings = [];
  for (const raw of list) {
    try {
      headers.push(normalizeReceiptHeader(raw, month));
    } catch (err) {
      if (!(err instanceof NormalizeError)) throw err;
      warnings.push(err.message);
    }
  }
  return { headers, warnings };
}

// The timestamp is the store's local wall-clock time encoded as UTC (epoch seconds), so it is
// formatted in UTC and never converted to a zone.
function receiptDateTime(seconds) {
  if (!Number.isInteger(seconds) || seconds < 946_684_800 || seconds > 4_102_444_800) return { date: null, time: null };
  const iso = new Date(seconds * 1000).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}

// A line's quantity is itemAmount, a whole number. A zero, negative, or missing one (a return or
// a discount line) counts as its absolute value, or 1, so the line is kept: the lines' prices
// add up to the receipt's subtotal only with it.
function lineQuantity(value) {
  const number = Math.abs(typeof value === 'string' && value.trim() !== '' ? Number(value) : value);
  return Number.isInteger(number) && number >= 1 && number <= 100_000 ? number : 1;
}

// One shoppingHistoryItems[] entry. `id` is an internal 11-digit number, not a UPC, and
// `itemPrice` and `originalPrice` are unverified, so neither is sent: the line goes to the server
// by name, and `price` (the line total paid, in dollars) is the reduced total. Deposit and bag
// lines (itemType 209) are kept as lines; the server flags them by name.
export function normalizeLineItem(raw, index) {
  const label = `line ${index + 1}`;
  const name = cleanText(pick(raw, 'itemName', 'name'), 200);
  if (name === null) throw new NormalizeError(`${label}: no name`);
  const item = { name, quantity: lineQuantity(raw && raw.itemAmount), weight_item: false };
  const total = parseCents(pick(raw, 'price'));
  if (total !== null) item.reduced_total_cents = total;
  return item;
}

// A receipt detail response to the shape POST /api/v1/receipts takes. `header` is the normalized
// list entry for the same receipt (the detail has no receipt ID of its own).
export function normalizeReceiptDetail(json, header = {}) {
  const label = header.receipt_id ? `receipt ${header.receipt_id}: ` : '';
  const history = json && typeof json === 'object' ? json.shoppingHistory : undefined;
  const rows = json && typeof json === 'object' ? json.shoppingHistoryItems : undefined;
  if (!history || typeof history !== 'object' || !Array.isArray(rows)) {
    throw new NormalizeError(`${label}unrecognized receipt response`);
  }
  const receipt_id = header.receipt_id ?? null;
  if (receipt_id === null) throw new NormalizeError('receipt has no usable id');
  const { date, time } = receiptDateTime(history.timestamp);
  const purchase_date = date ?? header.purchase_date ?? null;
  if (purchase_date === null) throw new NormalizeError(`receipt ${receipt_id}: missing or invalid date`);
  if (rows.length > MAX_LINE_ITEMS) throw new NormalizeError(`receipt ${receipt_id}: more than ${MAX_LINE_ITEMS} line items`);

  let line_items;
  try {
    line_items = rows.map((row, i) => normalizeLineItem(row, i));
  } catch (err) {
    if (err instanceof NormalizeError) throw new NormalizeError(`receipt ${receipt_id}: ${err.message}`);
    throw err;
  }
  const receipt = { receipt_id, purchase_date, line_items, item_count: line_items.length };
  const purchase_time = date !== null ? time : null;
  if (purchase_time !== null) receipt.purchase_time = purchase_time;
  // branchId names the store. The rest of branchDetails (the address) and tenders are not read.
  const store = cleanId(pick(json.branchDetails, 'branchId'));
  if (store !== null) receipt.store_id = store;
  const total = parseCents(pick(history, 'totalAmount')) ?? header.final_total_cents ?? null;
  if (total !== null) receipt.final_total_cents = total;
  const tax = parseCents(pick(history, 'tax')) ?? header.tax_cents ?? null;
  if (tax !== null) receipt.tax_cents = tax;
  return receipt;
}
