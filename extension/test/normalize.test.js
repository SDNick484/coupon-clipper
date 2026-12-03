import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NormalizeError,
  normalizeDate,
  normalizeDisplayDate,
  normalizeReceipt,
  normalizeReceiptDetail,
  normalizeReceiptHeader,
  normalizeTime,
  parseBasketDiscounts,
  parseCents,
  parseDiscounts,
  parsePosDateTime,
} from '../vendors/safeway-normalize.js';
import { fixture } from './helpers.js';

// Synthetic receipt IDs in the captured 24-hex form (see the fixtures).
const R101 = 'aaaa00000000000000000101';
const R102 = 'aaaa00000000000000000102';

const detail = (name) => fixture(name).receipts[0];

test('line discounts map category to the type and amount to cents, keeping repeats and order', () => {
  assert.deepEqual(
    parseDiscounts([
      { code: '9001', amount: '0.68', category: 'Savings' },
      { code: '9001', amount: '0.07', category: 'Savings' },
      { code: '9002', amount: '0.22', category: 'Sale Savings' },
    ]),
    [
      { type: 'Savings', amount_cents: 68 },
      { type: 'Savings', amount_cents: 7 },
      { type: 'Sale Savings', amount_cents: 22 },
    ],
  );
});

test('empty, missing, and malformed discount lists give an empty list or skip the entry', () => {
  assert.deepEqual(parseDiscounts([]), []);
  assert.deepEqual(parseDiscounts(undefined), []);
  assert.deepEqual(parseDiscounts('Savings:0.10'), []);
  assert.deepEqual(
    parseDiscounts([
      { code: '9001', amount: '0.10', category: 'Savings' },
      { code: '9002', amount: '0.20' }, // no category
      { code: '9003', amount: 'abc', category: 'Savings' },
      null,
    ]),
    [{ type: 'Savings', amount_cents: 10 }],
  );
});

test('more than 20 discounts are merged by type so the server limit holds and the total is kept', () => {
  const list = Array.from({ length: 30 }, (_, i) => ({ code: '1', amount: '0.01', category: `Type${i % 3}` }));
  const result = parseDiscounts(list);
  assert.equal(result.length, 3);
  assert.equal(result.reduce((sum, d) => sum + d.amount_cents, 0), 30);
});

test('basket discounts are summed; an empty or missing list is null', () => {
  assert.equal(parseBasketDiscounts([{ name: 'x', amount: '0.50', typeCode: '1', category: 'Calculated' }]), 50);
  assert.equal(parseBasketDiscounts([{ amount: '0.50' }, { amount: '1.25' }]), 175);
  assert.equal(parseBasketDiscounts([]), null);
  assert.equal(parseBasketDiscounts(undefined), null);
  assert.equal(parseBasketDiscounts('Calculated:0.50'), null);
});

test('money strings become integer cents without float drift', () => {
  assert.equal(parseCents('5.99'), 599);
  assert.equal(parseCents('0.58'), 58);
  assert.equal(parseCents('$1,234.50'), 123450);
  assert.equal(parseCents('-0.50'), -50);
  assert.equal(parseCents('0'), 0);
  assert.equal(parseCents(0.6), 60);
  assert.equal(parseCents(''), null);
  assert.equal(parseCents('abc'), null);
  assert.equal(parseCents('999999999'), null);
});

test('times and dates are converted to the server formats', () => {
  assert.equal(normalizeTime('06:57 PM'), '18:57');
  assert.equal(normalizeTime('12:05 AM'), '00:05');
  assert.equal(normalizeTime('12:30 PM'), '12:30');
  assert.equal(normalizeTime('18:57'), '18:57');
  assert.equal(normalizeTime('25:00'), null);
  assert.equal(normalizeTime('13:00 PM'), null);
  assert.equal(normalizeDate('2026-11-20'), '2026-11-20');
  assert.equal(normalizeDate('2026-02-30'), null);
  assert.equal(normalizeDate('nope'), null);
  assert.equal(normalizeDisplayDate('Nov 20, 2026'), '2026-11-20');
  assert.equal(normalizeDisplayDate('Dec 1, 2026'), '2026-12-01');
  assert.equal(normalizeDisplayDate('Feb 30, 2026'), null);
  assert.equal(normalizeDisplayDate('Foo 1, 2026'), null);
  assert.equal(normalizeDisplayDate('2026-12-01'), null);
});

test('posDateTime is read in both captured forms, with and without milliseconds and Z', () => {
  assert.deepEqual(parsePosDateTime('2026-11-20T18:57:00.000Z'), { date: '2026-11-20', time: '18:57' });
  assert.deepEqual(parsePosDateTime('2026-11-20T18:57:00'), { date: '2026-11-20', time: '18:57' });
  assert.deepEqual(parsePosDateTime('2026-11-20'), { date: null, time: null });
  assert.deepEqual(parsePosDateTime(undefined), { date: null, time: null });
});

test('the store-local display strings win over posDateTime; posDateTime fills in without them', () => {
  // If posDateTime's Z is real UTC, an evening purchase is the next day there.
  const raw = { _id: R101, posDateTime: '2026-11-21T02:57:00.000Z', dateString: 'Nov 20, 2026', timeString: '06:57 PM' };
  const header = normalizeReceiptHeader(raw);
  assert.equal(header.purchase_date, '2026-11-20');
  assert.equal(header.purchase_time, '18:57');
  const bare = normalizeReceiptHeader({ _id: R101, posDateTime: '2026-11-20T18:57:00' });
  assert.equal(bare.purchase_date, '2026-11-20');
  assert.equal(bare.purchase_time, '18:57');
});

test('a receipt list entry becomes a header in the ingest shape', () => {
  const [first, second] = fixture('receipt-list.json').receipts;
  assert.deepEqual(normalizeReceiptHeader(first), {
    receipt_id: R101,
    purchase_date: '2026-11-20',
    purchase_time: '18:57',
    item_count: 3,
    final_total_cents: 1148,
  });
  assert.equal(normalizeReceiptHeader(second).purchase_time, '10:05');
});

test('a receipt detail merges with its list header and normalizes every line', () => {
  const [first] = fixture('receipt-list.json').receipts;
  const receipt = normalizeReceiptDetail(fixture('receipt-detail-101.json'), normalizeReceiptHeader(first));
  const { line_items: lines, ...header } = receipt;
  // Every receipt field the server takes comes through.
  assert.deepEqual(header, {
    receipt_id: R101,
    purchase_date: '2026-11-20',
    purchase_time: '18:57',
    store_id: '9999',
    item_count: 3,
    regular_total_cents: 1348,
    discount_total_cents: 200,
    final_total_cents: 1148,
    tax_cents: 0,
  });
  assert.equal(lines.length, 3);
  // A line with two discounts, of both types.
  assert.deepEqual(lines[0], {
    upc: '00000001001',
    name: 'Example Diet Cola 12 Pack',
    quantity: 1,
    weight_item: false,
    bpn: '100000001',
    department: 'Beverages',
    regular_price_cents: 899,
    discount_cents: 200,
    reduced_price_cents: 699,
    regular_total_cents: 899,
    discount_total_cents: 200,
    reduced_total_cents: 699,
    discounts: [
      { type: 'Savings', amount_cents: 75 },
      { type: 'Sale Savings', amount_cents: 125 },
    ],
  });
  // A weight item (a 4-digit PLU): the quantity is the weight, it has no bpn, no discounts.
  assert.deepEqual(lines[1], {
    upc: '4999',
    name: 'Example Bananas',
    quantity: 1.45,
    weight_item: true,
    department: 'Produce',
    regular_price_cents: 69,
    discount_cents: 0,
    reduced_price_cents: 69,
    regular_total_cents: 100,
    discount_total_cents: 0,
    reduced_total_cents: 100,
  });
  assert.equal(lines[2].upc, '99999');
  assert.equal(lines[2].bpn, '100000003');
});

test('tax comes from tax.amount, basket discounts are summed, and the nameless line is kept', () => {
  const [, second] = fixture('receipt-list.json').receipts;
  const receipt = normalizeReceiptDetail(fixture('receipt-detail-102.json'), normalizeReceiptHeader(second));
  assert.equal(receipt.receipt_id, R102);
  assert.equal(receipt.tax_cents, 42);
  assert.equal(receipt.basket_discount_cents, 50);
  assert.equal(receipt.final_total_cents, 711);
  const [unnamed, discounted] = receipt.line_items;
  assert.equal(unnamed.name, 'Item name not found');
  assert.equal(unnamed.upc, '0000002002');
  assert.equal('bpn' in unnamed, false);
  assert.deepEqual(discounted.discounts, [{ type: 'Savings', amount_cents: 30 }]);
});

test('the integer taxAmount is never read: without tax.amount, tax is left out', () => {
  const raw = detail('receipt-detail-102.json');
  raw.taxAmount = 9999;
  assert.equal(normalizeReceipt(raw, { receipt_id: R102 }).tax_cents, 42);
  delete raw.tax;
  assert.equal('tax_cents' in normalizeReceipt(raw, { receipt_id: R102 }), false);
});

test('a nameless line keeps its UPC under the "Item name not found" name', () => {
  const header = { receipt_id: R102, purchase_date: '2026-11-27' };
  const receipt = normalizeReceipt({ items: [{ id: '0000002002', quantity: 1 }] }, header);
  assert.equal(receipt.line_items[0].name, 'Item name not found');
});

test('the payload carries only fields the server accepts', () => {
  const allowedReceipt = new Set([
    'receipt_id', 'purchase_date', 'purchase_time', 'store_id', 'item_count',
    'regular_total_cents', 'discount_total_cents', 'final_total_cents', 'tax_cents',
    'basket_discount_cents', 'line_items',
  ]);
  const allowedLine = new Set([
    'upc', 'bpn', 'name', 'department', 'quantity', 'weight_item', 'regular_price_cents',
    'discount_cents', 'reduced_price_cents', 'regular_total_cents', 'discount_total_cents',
    'reduced_total_cents', 'discounts',
  ]);
  for (const name of ['receipt-detail-101.json', 'receipt-detail-102.json']) {
    const receipt = normalizeReceiptDetail(fixture(name), { receipt_id: R101 });
    for (const key of Object.keys(receipt)) assert.ok(allowedReceipt.has(key), key);
    for (const item of receipt.line_items) {
      for (const key of Object.keys(item)) assert.ok(allowedLine.has(key), key);
      for (const d of item.discounts || []) assert.deepEqual(Object.keys(d).sort(), ['amount_cents', 'type']);
    }
  }
});

test('no personal field from the detail (card, household, loyalty, tenders, address, phone) is forwarded', () => {
  const pii = ['clubcard', 'hhid', 'loyalty', 'tenders', 'last4CardNumber', 'address', 'line1', 'line2',
    'city', 'state', 'zipcode', 'phone', 'accountId', 'paymentType', 'transactionId', 'barCode'];
  for (const name of ['receipt-detail-101.json', 'receipt-detail-102.json']) {
    const raw = fixture(name);
    // The fixture carries every one of them, so the test means something.
    const source = raw.receipts[0];
    for (const key of ['clubcard', 'hhid', 'loyalty', 'tenders', 'last4CardNumber', 'address', 'phone']) {
      assert.ok(key in source, `${name} has ${key}`);
    }
    const receipt = normalizeReceiptDetail(raw, { receipt_id: R101 });
    const keys = new Set();
    const walk = (value) => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
          keys.add(k);
          walk(v);
        }
      }
    };
    walk(receipt);
    for (const key of pii) assert.equal(keys.has(key), false, `${key} reached the payload`);
    const text = JSON.stringify(receipt);
    assert.doesNotMatch(text, /00000000099|00000000098|example-account|Example Way|Exampleville|555-0100/);
  }
});

test('receipts the server would refuse are rejected here with a reason', () => {
  const header = { receipt_id: R101, purchase_date: '2026-11-20' };
  assert.throws(() => normalizeReceipt({ items: [{ name: 'x', quantity: 1 }] }, header), NormalizeError);
  // The old guessed name "upc" is not read: the item's id is the UPC.
  assert.throws(() => normalizeReceipt({ items: [{ upc: '1', name: 'x', quantity: 1 }] }, header), /id \(UPC\)/);
  assert.throws(() => normalizeReceipt({ items: [{ id: '1', name: 'x' }] }, header), /quantity/);
  assert.throws(() => normalizeReceipt({}, header), /no line items/);
  assert.throws(() => normalizeReceipt({ _id: 'aaaa00000000000000000999', items: [] }, header), /another receipt/);
  assert.throws(() => normalizeReceiptHeader({ _id: 'bad id!', posDateTime: '2026-11-20T18:57:00' }), /usable id/);
  assert.throws(() => normalizeReceiptHeader({ _id: R101, posDateTime: 'x' }), /date/);
  // The 27-digit transactionId is not the receipt ID.
  assert.throws(() => normalizeReceiptHeader({ transactionId: '1', posDateTime: '2026-11-20T18:57:00' }), /usable id/);
  const tooMany = { items: Array.from({ length: 501 }, () => ({ id: '1', name: 'x', quantity: 1 })) };
  assert.throws(() => normalizeReceipt(tooMany, header), /more than 500/);
});

test('the detail response must be {"receipts": [one receipt]}', () => {
  const header = { receipt_id: R101, purchase_date: '2026-11-20' };
  assert.throws(() => normalizeReceiptDetail({}, header), /unrecognized receipt detail/);
  assert.throws(() => normalizeReceiptDetail({ receipts: [] }, header), /unrecognized receipt detail/);
  assert.throws(() => normalizeReceiptDetail(detail('receipt-detail-101.json'), header), /unrecognized/);
  const two = { receipts: [detail('receipt-detail-101.json'), detail('receipt-detail-102.json')] };
  assert.throws(() => normalizeReceiptDetail(two, header), /unrecognized/);
});

test('control characters and over-long names are cleaned', () => {
  const header = { receipt_id: R101, purchase_date: '2026-11-20' };
  const raw = { items: [{ id: '1', name: `Odd\u0000\nname ${'x'.repeat(300)}`, quantity: 1 }] };
  const name = normalizeReceipt(raw, header).line_items[0].name;
  assert.ok(name.length <= 200);
  assert.doesNotMatch(name, /\p{Cc}/u);
});
