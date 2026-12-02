// Pure functions that turn Safeway's raw receipt data into the payload shapes in docs/api.md
// "## Ingest". Safeway's raw payload is dropped here and never stored or forwarded.
//
// UNVERIFIED: docs/safeway-api.md records the receipt endpoints but not the response field
// names. The raw names below are assumptions, taken from the columns of the owner's CSV export
// (design 6.6) plus common camelCase variants. Each field is read through pick() so the first
// name that is present wins. When someone captures a real receipt response, adjust the alias
// lists here and the fixtures in extension/test/fixtures/.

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

// "2026-11-20", an ISO date-time starting with one, or "11/20/2026" to "2026-11-20".
export function normalizeDate(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  let match = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/);
  let year;
  let month;
  let day;
  if (match) {
    [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if ((match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) {
    [year, month, day] = [Number(match[3]), Number(match[1]), Number(match[2])];
  } else {
    return null;
  }
  if (!realDate(year, month, day)) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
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

// Safeway's discount string: "Savings:0.58|Sale Savings:0.99" (types repeat; empty is fine).
// Pieces that are not "Type:amount" are skipped.
export function parseDiscountTypes(value) {
  if (value === undefined || value === null) return [];
  const entries = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      const type = cleanText(pick(item, 'type', 'name'), 64);
      const cents = parseCents(pick(item, 'amount', 'value'));
      if (type !== null && cents !== null) entries.push({ type, amount_cents: cents });
    }
    return capDiscounts(entries);
  }
  for (const piece of String(value).split('|')) {
    const index = piece.lastIndexOf(':');
    if (index <= 0) continue;
    const type = cleanText(piece.slice(0, index), 64);
    const cents = parseCents(piece.slice(index + 1));
    if (type !== null && cents !== null) entries.push({ type, amount_cents: cents });
  }
  return capDiscounts(entries);
}

// "Calculated:5.00", "5.00", or a number to cents. Empty is null.
export function parseBasketDiscount(value) {
  if (typeof value === 'string') {
    const index = value.lastIndexOf(':');
    return parseCents(index >= 0 ? value.slice(index + 1) : value);
  }
  return parseCents(value);
}

const LINE_PRICE_FIELDS = [
  ['regular_price_cents', ['regular_price', 'regularPrice']],
  ['discount_cents', ['discount', 'discountAmount']],
  ['reduced_price_cents', ['reduced_price', 'reducedPrice']],
  ['regular_total_cents', ['regular_total', 'regularTotal']],
  ['discount_total_cents', ['discount_total', 'discountTotal']],
  ['reduced_total_cents', ['reduced_total', 'reducedTotal']],
];

export function normalizeLineItem(raw, index) {
  const label = `line ${index + 1}`;
  const upc = cleanId(pick(raw, 'upc', 'upcCode', 'itemCode'));
  if (upc === null) throw new NormalizeError(`${label}: missing or invalid upc`);
  const quantity = parseQuantity(pick(raw, 'quantity', 'qty', 'weight'));
  if (quantity === null) throw new NormalizeError(`${label}: missing or invalid quantity`);
  const item = {
    upc,
    name: cleanText(pick(raw, 'name', 'itemName', 'description'), 200) || 'Item name not found',
    quantity,
    weight_item: parseBool(pick(raw, 'weight_item', 'weightItem', 'isWeightItem')),
  };
  const bpn = cleanId(pick(raw, 'bpn', 'baseProductNumber'));
  if (bpn !== null) item.bpn = bpn;
  const department = cleanText(pick(raw, 'department', 'departmentName'), 100);
  if (department !== null) item.department = department;
  for (const [field, names] of LINE_PRICE_FIELDS) {
    const cents = parseCents(pick(raw, ...names));
    if (cents !== null) item[field] = cents;
  }
  const discounts = parseDiscountTypes(pick(raw, 'discount_types', 'discountTypes', 'discounts'));
  if (discounts.length > 0) item.discounts = discounts;
  return item;
}

const RECEIPT_TOTAL_FIELDS = [
  ['regular_total_cents', ['regular_total', 'regularTotal']],
  ['discount_total_cents', ['discount_total', 'discountTotal']],
  ['final_total_cents', ['final_total', 'finalTotal']],
  ['tax_cents', ['tax', 'taxAmount']],
];

// The header fields present in a raw receipt or list entry, normalized. Missing or unusable
// fields are left out.
function readHeaderFields(raw) {
  const header = {};
  const receipt_id = cleanId(pick(raw, 'receipt_id', 'receiptId', 'transactionId', 'id'));
  if (receipt_id !== null) header.receipt_id = receipt_id;
  const purchase_date = normalizeDate(
    pick(raw, 'purchase_date', 'purchaseDate', 'date', 'transactionDate'),
  );
  if (purchase_date !== null) header.purchase_date = purchase_date;
  const purchase_time = normalizeTime(pick(raw, 'purchase_time', 'purchaseTime', 'transactionTime', 'time'));
  if (purchase_time !== null) header.purchase_time = purchase_time;
  const store_id = cleanId(pick(raw, 'store_id', 'storeId'));
  if (store_id !== null) header.store_id = store_id;
  const item_count = parseCount(pick(raw, 'item_count', 'itemCount'));
  if (item_count !== null) header.item_count = item_count;
  for (const [field, names] of RECEIPT_TOTAL_FIELDS) {
    const cents = parseCents(pick(raw, ...names));
    if (cents !== null) header[field] = cents;
  }
  const basket = parseBasketDiscount(pick(raw, 'basket_discounts', 'basketDiscounts'));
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

// A full receipt in the shape POST /api/v1/receipts takes. `header` is the normalized list
// entry for the same receipt, if any: fields the detail response lacks come from it.
export function normalizeReceipt(raw, header = {}) {
  const own = readHeaderFields(raw);
  if (header.receipt_id && own.receipt_id && own.receipt_id !== header.receipt_id) {
    throw new NormalizeError(`receipt ${header.receipt_id}: the response is for another receipt`);
  }
  const merged = requireIdAndDate({ ...header, ...own });
  const id = merged.receipt_id;
  const rawItems = pick(raw, 'line_items', 'lineItems', 'items');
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
