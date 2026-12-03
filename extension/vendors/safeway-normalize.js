// Pure functions that turn Safeway's raw receipt data into the payload shapes in docs/api.md
// "## Ingest". Safeway's raw payload is dropped here and never stored or forwarded.
//
// The receipt field names are the ones captured from the live instore responses on 2026-12-02
// and recorded in docs/safeway-api.md "Receipts". Each output field is built from named input
// fields only, so nothing else in the response (the Club Card number, household ID, loyalty
// block, tenders, card digits, store address, or phone) can reach the server.

export const MAX_CENTS = 10_000_000; // the server's money limit
export const MAX_LINE_ITEMS = 500;
export const MAX_DISCOUNTS = 20;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

export class NormalizeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NormalizeError';
  }
}

export function pick(obj, ...names) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const name of names) {
    const value = obj[name];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

// Strips control characters, collapses whitespace, and cuts to max characters.
export function cleanText(value, max) {
  if (value === undefined || value === null) return null;
  const text = String(value).replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim();
  return text === '' ? null : text.slice(0, max);
}

export function cleanId(value) {
  const text = cleanText(value, 64);
  return text !== null && ID_PATTERN.test(text) ? text : null;
}

// "5.99", "$5.99", "-0.50", or the number 5.99 to integer cents. Anything else is null.
export function parseCents(value) {
  let number;
  if (typeof value === 'number') {
    number = value;
  } else if (typeof value === 'string') {
    const text = value.replace(/[$,\s]/g, '');
    if (!/^-?(\d+\.?\d*|\.\d+)$/.test(text)) return null;
    number = Number(text);
  } else {
    return null;
  }
  if (!Number.isFinite(number)) return null;
  const cents = Math.round(number * 100);
  if (Math.abs(cents) > MAX_CENTS) return null;
  return cents === 0 ? 0 : cents;
}

export function parseCount(value) {
  const number = typeof value === 'string' ? Number(value.trim()) : value;
  return Number.isInteger(number) && number >= 0 && number <= 100_000 ? number : null;
}

// Quantity, or the weight for a weight item. Not rounded.
export function parseQuantity(value) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number >= 0 && number <= 100_000
    ? number
    : null;
}

export function parseBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return ['true', 'y', 'yes', '1'].includes(value.trim().toLowerCase());
  return false;
}

// "06:57 PM" or "18:57" to the 24-hour "HH:MM" the server wants. Null when it is neither.
export function normalizeTime(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?$/);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const meridiem = match[3] ? match[3].toLowerCase() : null;
  if (minute > 59) return null;
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (meridiem === 'pm' ? 12 : 0);
  } else if (hour > 23) {
    return null;
  }
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function realDate(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function formatDate(year, month, day) {
  if (!realDate(year, month, day)) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// "2026-11-20", an ISO date-time starting with one, or "11/20/2026" to "2026-11-20".
export function normalizeDate(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  let match = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/);
  if (match) return formatDate(Number(match[1]), Number(match[2]), Number(match[3]));
  if ((match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) {
    return formatDate(Number(match[3]), Number(match[1]), Number(match[2]));
  }
  return null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// The receipt's display date, "Nov 9, 2026", to "2026-11-09". Null when it is not that form.
export function normalizeDisplayDate(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),\s*(\d{4})$/);
  if (!match) return null;
  const month = MONTHS.indexOf(match[1].toLowerCase()) + 1;
  return month === 0 ? null : formatDate(Number(match[3]), month, Number(match[2]));
}

// posDateTime to { date, time }, reading the wall-clock digits as written. The list sends
// "2026-11-20T18:57:00.000Z" and the detail "2026-11-20T18:57:00" (no ms, no Z), so both forms
// are accepted. No time zone conversion is done: the server wants store-local values.
export function parsePosDateTime(value) {
  if (typeof value !== 'string') return { date: null, time: null };
  const match = value.trim().match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?Z?$/);
  if (!match) return { date: null, time: null };
  return { date: normalizeDate(match[1]), time: normalizeTime(match[2]) };
}

// The purchase date and time, which the server wants store-local. Both responses carry the
// display strings the purchases page shows (dateString "Nov 9, 2026", timeString "06:57 PM"),
// store local by definition, so they are read first when both parse. posDateTime is the
// fallback: its form varies (the list's ends in Z, the detail's has no zone), and the masked
// capture could not show whether the Z one is really UTC, so it is not trusted over the display
// strings. When it is used, its digits are read as written.
function readDateTime(raw) {
  const pos = parsePosDateTime(pick(raw, 'posDateTime'));
  const shown = {
    date: normalizeDisplayDate(pick(raw, 'dateString')),
    time: normalizeTime(pick(raw, 'timeString')),
  };
  if (shown.date !== null && shown.time !== null) return shown;
  return { date: pos.date ?? shown.date, time: pos.time ?? shown.time };
}

// Keeps the list within the server's limit by adding up repeated types, which is lossless for
// the total. If it is still too long, the first MAX_DISCOUNTS stay.
function capDiscounts(entries) {
  if (entries.length <= MAX_DISCOUNTS) return entries;
  const byType = new Map();
  for (const entry of entries) {
    byType.set(entry.type, (byType.get(entry.type) || 0) + entry.amount_cents);
  }
  return [...byType].map(([type, amount_cents]) => ({ type, amount_cents })).slice(0, MAX_DISCOUNTS);
}

// A line's discounts: [{code, amount, category}], with category "Savings" or "Sale Savings",
// the same type names the CSV export's "Savings:0.58|Sale Savings:0.99" uses. The category is
// the server's discount type; the numeric code is not kept. Entries without a category or a
// usable amount are skipped.
export function parseDiscounts(value) {
  if (!Array.isArray(value)) return [];
  const entries = [];
  for (const item of value) {
    const type = cleanText(pick(item, 'category'), 64);
    const cents = parseCents(pick(item, 'amount'));
    if (type !== null && cents !== null) entries.push({ type, amount_cents: cents });
  }
  return capDiscounts(entries);
}

// basketDiscounts: [{name, amount, typeCode, category}], summed to cents. An empty or missing
// list is null, as the CSV import treats an empty basket_discounts column.
export function parseBasketDiscounts(value) {
  if (!Array.isArray(value)) return null;
  let total = null;
  for (const item of value) {
    const cents = parseCents(pick(item, 'amount'));
    if (cents !== null) total = (total ?? 0) + cents;
  }
  return total !== null && Math.abs(total) <= MAX_CENTS ? total : null;
}

const LINE_PRICE_FIELDS = [
  ['regular_price_cents', 'regularPrice'],
  ['discount_cents', 'discount'],
  ['reduced_price_cents', 'reducedPrice'],
  ['regular_total_cents', 'regularPriceTotal'],
  ['discount_total_cents', 'discountTotal'],
  ['reduced_total_cents', 'reducedPriceTotal'],
];

export const UNNAMED_ITEM = 'Item name not found';

// One entry of the detail's items[]. `id` is the UPC or PLU (there is no "upc" key); `bpn` is
// optional (13 of 19 lines had it); `quantity` is a whole number, or the weight for a weight
// item; money is numeric strings.
export function normalizeLineItem(raw, index) {
  const label = `line ${index + 1}`;
  const upc = cleanId(pick(raw, 'id'));
  if (upc === null) throw new NormalizeError(`${label}: missing or invalid id (UPC)`);
  const quantity = parseQuantity(pick(raw, 'quantity'));
  if (quantity === null) throw new NormalizeError(`${label}: missing or invalid quantity`);
  const item = {
    upc,
    // The site itself sends the literal "Item name not found" for some lines; it is kept as is.
    name: cleanText(pick(raw, 'name'), 200) || UNNAMED_ITEM,
    quantity,
    weight_item: parseBool(pick(raw, 'weightItem')),
  };
  const bpn = cleanId(pick(raw, 'bpn'));
  if (bpn !== null) item.bpn = bpn;
  const department = cleanText(pick(raw, 'department'), 100);
  if (department !== null) item.department = department;
  for (const [field, name] of LINE_PRICE_FIELDS) {
    const cents = parseCents(pick(raw, name));
    if (cents !== null) item[field] = cents;
  }
  const discounts = parseDiscounts(pick(raw, 'discounts'));
  if (discounts.length > 0) item.discounts = discounts;
  return item;
}

const RECEIPT_TOTAL_FIELDS = [
  ['regular_total_cents', 'regularPriceTotal'],
  ['discount_total_cents', 'discountTotal'],
  ['final_total_cents', 'finalTotal'],
];

// Tax comes from tax.amount. The detail also has a top-level `taxAmount`, an integer, but the
// masked capture cannot tell whether it is cents or whole dollars (every other money field is a
// decimal string in dollars, and tax.amount sits beside taxableAmount and percent in the same
// form), so it is not read. If tax.amount is missing, tax is left out rather than guessed.
function readTax(raw) {
  const tax = raw && typeof raw.tax === 'object' && raw.tax !== null ? raw.tax : null;
  return tax ? parseCents(pick(tax, 'amount')) : null;
}

// The header fields present in a raw receipt or list entry, normalized. Missing or unusable
// fields are left out. The list entry has _id, posDateTime, dateString, timeString,
// itemCount, and finalTotal; the detail adds storeId and the other totals.
function readHeaderFields(raw) {
  const header = {};
  const receipt_id = cleanId(pick(raw, '_id'));
  if (receipt_id !== null) header.receipt_id = receipt_id;
  const { date, time } = readDateTime(raw);
  if (date !== null) header.purchase_date = date;
  if (time !== null) header.purchase_time = time;
  const store_id = cleanId(pick(raw, 'storeId'));
  if (store_id !== null) header.store_id = store_id;
  const item_count = parseCount(pick(raw, 'itemCount'));
  if (item_count !== null) header.item_count = item_count;
  for (const [field, name] of RECEIPT_TOTAL_FIELDS) {
    const cents = parseCents(pick(raw, name));
    if (cents !== null) header[field] = cents;
  }
  const tax = readTax(raw);
  if (tax !== null) header.tax_cents = tax;
  const basket = parseBasketDiscounts(pick(raw, 'basketDiscounts'));
  if (basket !== null) header.basket_discount_cents = basket;
  return header;
}

function requireIdAndDate(header) {
  if (!header.receipt_id) throw new NormalizeError('receipt has no usable id');
  if (!header.purchase_date) {
    throw new NormalizeError(`receipt ${header.receipt_id}: missing or invalid date`);
  }
  return header;
}

// What the receipt list gives for one receipt. Throws NormalizeError when the receipt ID or
// date is missing, because the server requires both.
export function normalizeReceiptHeader(raw) {
  return requireIdAndDate(readHeaderFields(raw));
}

// A full receipt in the shape POST /api/v1/receipts takes. `raw` is one receipt object (the
// entry inside the detail response). `header` is the normalized list entry for the same
// receipt, if any: fields the detail lacks (its _id, if absent) come from it.
export function normalizeReceipt(raw, header = {}) {
  const own = readHeaderFields(raw);
  if (header.receipt_id && own.receipt_id && own.receipt_id !== header.receipt_id) {
    throw new NormalizeError(`receipt ${header.receipt_id}: the response is for another receipt`);
  }
  const merged = requireIdAndDate({ ...header, ...own });
  const id = merged.receipt_id;
  const rawItems = pick(raw, 'items');
  if (!Array.isArray(rawItems)) {
    throw new NormalizeError(`receipt ${id}: no line items in the response`);
  }
  if (rawItems.length > MAX_LINE_ITEMS) {
    throw new NormalizeError(`receipt ${id}: more than ${MAX_LINE_ITEMS} line items`);
  }
  try {
    return { ...merged, line_items: rawItems.map((item, i) => normalizeLineItem(item, i)) };
  } catch (err) {
    if (err instanceof NormalizeError) throw new NormalizeError(`receipt ${id}: ${err.message}`);
    throw err;
  }
}

// The detail response is {"receipts": [one receipt]}. Anything else is refused.
export function normalizeReceiptDetail(json, header = {}) {
  const list = json && typeof json === 'object' ? json.receipts : undefined;
  if (!Array.isArray(list) || list.length !== 1 || !list[0] || typeof list[0] !== 'object') {
    const label = header.receipt_id ? `receipt ${header.receipt_id}: ` : '';
    throw new NormalizeError(`${label}unrecognized receipt detail response`);
  }
  return normalizeReceipt(list[0], header);
}

// ---- Offers (docs/safeway-api.md "Offer list") -------------------------------------------
//
// The field names here are the ones recorded in docs/safeway-api.md. Each raw offer becomes the
// POST /api/v1/offers shape in docs/api.md; the raw object is dropped.

export const MAX_OFFER_NAME = 300;
export const MAX_OFFER_DESCRIPTION = 2000;
const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _./&-]*$/;
// Epoch milliseconds the server will take: 2000-01-01 to 2100-01-01.
const MIN_EPOCH_MS = 946_684_800_000;
const MAX_EPOCH_MS = 4_102_444_800_000;

// A program or type code ('SC', 'ITEM_DISCOUNT', 'DELI CHICKEN'), or null.
export function cleanCode(value) {
  const text = cleanText(value, 64);
  return text !== null && CODE_PATTERN.test(text) ? text : null;
}

// "1767225600000" (epoch ms, as a string or number) to "2026-01-01T00:00:00.000Z", or null.
export function epochToIso(value) {
  const text = typeof value === 'string' ? value.trim() : value;
  const ms = typeof text === 'number' ? text : /^\d{1,15}$/.test(text || '') ? Number(text) : NaN;
  if (!Number.isFinite(ms) || ms < MIN_EPOCH_MS || ms > MAX_EPOCH_MS) return null;
  return new Date(Math.trunc(ms)).toISOString();
}

// An offer's `endDate` to the end of the calendar day it names, as an ISO string in UTC, or null.
//
// Safeway's `endDate` is not a cutoff instant. It is a date carried as epoch milliseconds for
// 19:00 UTC on that date (11:00 AM Pacific): offers the site shows as "Expires 12/2/2026" arrive as
// 2026-12-02T19:00:00Z (captured 2026-12-02), and the site still lets them be clipped all that day.
// Using the raw instant would call every offer "ended" from late morning on its last day, so the
// date is taken and `ends_at` is 23:59:59.999 of it in the browser's local time zone.
//
// The date is read as the UTC date of the value, not the Pacific one. On the captured data they
// are the same, because 19:00 UTC is mid-day in both. The UTC date is the one the carrier value
// was built around (a date at a fixed UTC hour), and it needs no time zone database. A value that
// strayed across midnight would name the next day by this rule: 23:59:59.999Z is still that
// UTC date, and 00:00:00.000Z is the next one.
export function endOfLocalDayIso(value) {
  const iso = epochToIso(value);
  if (iso === null) return null;
  const day = new Date(iso);
  const end = new Date(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 23, 59, 59, 999);
  return end.toISOString();
}

function parseAmount(value) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number >= 0 && number <= 1e9
    ? number
    : null;
}

function normalizeContinuity(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const progress = parseAmount(raw.progressValue);
  const target = parseAmount(raw.targetValue);
  if (progress === null || target === null) return null;
  const continuity = { progress, target };
  const units = cleanText(raw.units, 32);
  if (units !== null) continuity.units = units;
  return continuity;
}

const OFFER_STATUS = { U: 'unclipped', C: 'clipped' };

// One gallery offer to the server's offer shape. Throws NormalizeError when the offer has no
// usable ID, program, or status, since the server requires all three.
export function normalizeOffer(raw, key) {
  const offer_id = cleanId(pick(raw, 'offerId') ?? key);
  if (offer_id === null) throw new NormalizeError('offer has no usable id');
  const program = cleanCode(pick(raw, 'offerPgm'));
  if (program === null) throw new NormalizeError(`offer ${offer_id}: missing or invalid offerPgm`);
  const status = OFFER_STATUS[cleanText(pick(raw, 'status'), 4)];
  if (!status) throw new NormalizeError(`offer ${offer_id}: unknown status`);

  const offer = { offer_id, program, status };
  const codes = [
    ['program_type', pick(raw, 'offerProgramType', 'offerProtoType')],
    ['promo_type', pick(raw, 'programType')],
    ['promo_subtype', pick(raw, 'programSubType')],
    ['usage_type', pick(raw, 'usageType')],
  ];
  for (const [field, value] of codes) {
    const code = cleanCode(value);
    if (code !== null) offer[field] = code;
  }
  const categories = raw && raw.hierarchies && Array.isArray(raw.hierarchies.categories)
    ? raw.hierarchies.categories
    : [];
  const texts = [
    ['name', pick(raw, 'name'), MAX_OFFER_NAME],
    ['brand', pick(raw, 'brand'), MAX_OFFER_NAME],
    ['description', pick(raw, 'description', 'ecomDescription'), MAX_OFFER_DESCRIPTION],
    ['category', pick(raw, 'category') ?? categories[0], 100],
    ['value_text', pick(raw, 'offerPrice'), 200],
  ];
  for (const [field, value, max] of texts) {
    const text = typeof value === 'object' ? null : cleanText(value, max);
    if (text !== null) offer[field] = text;
  }
  const regular = parseCents(pick(raw, 'regularPrice'));
  if (regular !== null && regular >= 0) offer.regular_price_cents = regular;
  const continuity = normalizeContinuity(pick(raw, 'continuity'));
  if (continuity !== null) offer.continuity = continuity;
  const starts = epochToIso(pick(raw, 'startDate'));
  if (starts !== null) offer.starts_at = starts;
  const ends = endOfLocalDayIso(pick(raw, 'endDate'));
  if (ends !== null) offer.ends_at = ends;
  return offer;
}

// The offer list response to { offers, warnings }. Offers that cannot be normalized are left
// out and described in warnings. A repeated offer ID keeps the first copy.
export function normalizeOfferList(json) {
  const gallery = json && typeof json === 'object' ? json.companionGalleryOffer : undefined;
  if (!gallery || typeof gallery !== 'object') {
    throw new NormalizeError('unrecognized offer list response');
  }
  const entries = Array.isArray(gallery) ? gallery.map((raw) => [undefined, raw]) : Object.entries(gallery);
  const offers = [];
  const warnings = [];
  const seen = new Set();
  for (const [key, raw] of entries) {
    try {
      const offer = normalizeOffer(raw, key);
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

// ---- Clip responses (docs/safeway-api.md "Clip") -----------------------------------------

// An offer that is already clipped (captured 2026-12-02 by resending a clip): HTTP 200, each item
// with status 0, errorCd and faultCode.code "EMJOC4007E", and errorMsg and faultCode.description
// "Duplicate, item already clipped". The code is the signal; the wording is a fallback in case
// the code changes or an HTTP error carries only a message.
export const ALREADY_CLIPPED_CODE = 'EMJOC4007E';
const ALREADY_CLIPPED = /already\s+(?:been\s+)?(?:clipped|added|loaded)/i;

export function isAlreadyClippedMessage(text) {
  return typeof text === 'string' && ALREADY_CLIPPED.test(text);
}

function isAlreadyClippedItem(item) {
  if (!item || typeof item !== 'object') return false;
  const fault = item.faultCode && typeof item.faultCode === 'object' ? item.faultCode : null;
  if (item.errorCd === ALREADY_CLIPPED_CODE || (fault && fault.code === ALREADY_CLIPPED_CODE)) return true;
  return isAlreadyClippedMessage(itemMessage(item));
}

// A short message for logs and the run record. Long digit runs (account numbers, if a message
// ever carried one) are masked.
export function safeMessage(value, max = 200) {
  const text = cleanText(value, max * 2);
  return text === null ? null : text.replace(/\d{6,}/g, '#').slice(0, max);
}

function itemMessage(item) {
  const fault = item && item.faultCode && typeof item.faultCode === 'object' ? item.faultCode : null;
  const text = pick(item, 'errorMsg', 'errorMessage', 'message', 'errorDesc') ?? pick(fault, 'description')
    ?? pick(item, 'errorCd', 'errorCode');
  return typeof text === 'object' ? null : safeMessage(text);
}

// The clip response to { ok, alreadyClipped?, error? }. Success is the "C" item for this offer
// with status 1, as recorded in docs/safeway-api.md. The adapter sends only a "C" item, so no "L"
// item is required; any other items in the response (the site's "L" echo) do not decide it.
export function parseClipResponse(json, offerId) {
  const items = json && Array.isArray(json.items) ? json.items : null;
  if (!items || items.length === 0) return { ok: false, error: 'the clip response had no items' };
  const good = (item) => item && Number(item.status) === 1;
  const clipItem = items.find((item) => item && item.clipType === 'C' && String(item.itemId) === offerId);
  if (clipItem && good(clipItem)) return { ok: true };
  const failed = items.filter((item) => !good(item));
  const messages = failed.map(itemMessage).filter(Boolean);
  // Already clipped, by the code or else the wording. The clip ("C") item decides when there is
  // one (a failed "L" item alone does not undo a clip); without one, any failed item saying so counts.
  if (clipItem ? isAlreadyClippedItem(clipItem) : failed.some(isAlreadyClippedItem)) {
    return { ok: true, alreadyClipped: true };
  }
  if (!clipItem) return { ok: false, error: 'the clip response did not name this offer' };
  const statuses = items.map((item) => `${item && item.clipType}=${item && item.status}`).join(', ');
  return { ok: false, error: messages.length > 0 ? messages.join('; ') : `clip refused (${safeMessage(statuses)})` };
}
