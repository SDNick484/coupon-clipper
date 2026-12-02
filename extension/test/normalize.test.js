import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NormalizeError,
  normalizeDate,
  normalizeReceipt,
  normalizeReceiptHeader,
  normalizeTime,
  parseBasketDiscount,
  parseCents,
  parseDiscountTypes,
} from '../vendors/safeway-normalize.js';
import { fixture } from './helpers.js';

test('discount strings split into typed amounts in cents, keeping repeated types', () => {
  assert.deepEqual(parseDiscountTypes('Savings:0.58|Sale Savings:0.99'), [
    { type: 'Savings', amount_cents: 58 },
    { type: 'Sale Savings', amount_cents: 99 },
  ]);
  assert.deepEqual(parseDiscountTypes('Savings:0.68|Savings:0.07|Sale Savings:0.22'), [
    { type: 'Savings', amount_cents: 68 },
    { type: 'Savings', amount_cents: 7 },
    { type: 'Sale Savings', amount_cents: 22 },
  ]);
});

test('empty, missing, and malformed discount strings give an empty list or skip the piece', () => {
  assert.deepEqual(parseDiscountTypes(''), []);
  assert.deepEqual(parseDiscountTypes(undefined), []);
  assert.deepEqual(parseDiscountTypes('Savings:0.10|garbage|:5|Sale Savings:abc'), [
    { type: 'Savings', amount_cents: 10 },
  ]);
});

test('more than 20 discounts are merged by type so the server limit holds and the total is kept', () => {
  const text = Array.from({ length: 30 }, (_, i) => `Type${i % 3}:0.01`).join('|');
  const result = parseDiscountTypes(text);
  assert.equal(result.length, 3);
  assert.equal(result.reduce((sum, d) => sum + d.amount_cents, 0), 30);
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
  assert.equal(normalizeDate('2026-11-20T18:57:00Z'), '2026-11-20');
  assert.equal(normalizeDate('11/20/2026'), '2026-11-20');
  assert.equal(normalizeDate('2026-02-30'), null);
  assert.equal(normalizeDate('nope'), null);
});

test('basket discounts accept the Calculated:<amount> form', () => {
  assert.equal(parseBasketDiscount('Calculated:0.50'), 50);
  assert.equal(parseBasketDiscount('0.50'), 50);
  assert.equal(parseBasketDiscount(''), null);
});

test('a receipt list entry becomes a header in the ingest shape', () => {
  const [first, second] = fixture('receipt-list.json').receipts;
  assert.deepEqual(normalizeReceiptHeader(first), {
    receipt_id: '900000000101',
    purchase_date: '2026-11-20',
    purchase_time: '18:57',
    store_id: '9999',
    item_count: 2,
    regular_total_cents: 1498,
    discount_total_cents: 200,
    final_total_cents: 1298,
    tax_cents: 0,
  });
  assert.equal(normalizeReceiptHeader(second).basket_discount_cents, 50);
  assert.equal(normalizeReceiptHeader(second).tax_cents, 60);
});

test('a receipt detail merges with its list header and normalizes every line', () => {
  const [first] = fixture('receipt-list.json').receipts;
  const receipt = normalizeReceipt(fixture('receipt-detail-101.json'), normalizeReceiptHeader(first));
  assert.equal(receipt.receipt_id, '900000000101');
  assert.equal(receipt.purchase_date, '2026-11-20');
  assert.equal(receipt.final_total_cents, 1298);
  assert.equal(receipt.line_items.length, 2);
  assert.deepEqual(receipt.line_items[0], {
    upc: '000000001001',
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
      { type: 'Savings', amount_cents: 58 },
      { type: 'Sale Savings', amount_cents: 99 },
      { type: 'Savings', amount_cents: 43 },
    ],
  });
  // A weight item: the quantity is the weight, a blank bpn is left out.
  assert.equal(receipt.line_items[1].quantity, 1.45);
  assert.equal(receipt.line_items[1].weight_item, true);
  assert.equal('bpn' in receipt.line_items[1], false);
  assert.equal('discounts' in receipt.line_items[1], false);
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
  const raw = { ...fixture('receipt-detail-101.json'), loyaltyNumber: '123456789', token: 'secret' };
  raw.items[0].memberName = 'Someone';
  const receipt = normalizeReceipt(raw, { receipt_id: '900000000101', purchase_date: '2026-11-20' });
  for (const key of Object.keys(receipt)) assert.ok(allowedReceipt.has(key), key);
  for (const item of receipt.line_items) {
    for (const key of Object.keys(item)) assert.ok(allowedLine.has(key), key);
  }
  assert.doesNotMatch(JSON.stringify(receipt), /123456789|secret|Someone/);
});

test('a nameless line keeps its UPC under the "Item name not found" name', () => {
  const header = { receipt_id: '900000000102', purchase_date: '2026-11-27' };
  const receipt = normalizeReceipt({ items: [{ upc: '000000002002', quantity: 1 }] }, header);
  assert.equal(receipt.line_items[0].name, 'Item name not found');
});

test('receipts the server would refuse are rejected here with a reason', () => {
  const header = { receipt_id: '900000000101', purchase_date: '2026-11-20' };
  assert.throws(() => normalizeReceipt({ items: [{ name: 'x', quantity: 1 }] }, header), NormalizeError);
  assert.throws(() => normalizeReceipt({ items: [{ upc: '1', name: 'x' }] }, header), /quantity/);
  assert.throws(() => normalizeReceipt({}, header), /no line items/);
  assert.throws(() => normalizeReceipt({ transactionId: '900000000999', items: [] }, header), /another receipt/);
  assert.throws(() => normalizeReceiptHeader({ transactionId: 'bad id!', date: '2026-11-20' }), /usable id/);
  assert.throws(() => normalizeReceiptHeader({ transactionId: '1', date: 'x' }), /date/);
  const tooMany = { items: Array.from({ length: 501 }, () => ({ upc: '1', name: 'x', quantity: 1 })) };
  assert.throws(() => normalizeReceipt(tooMany, header), /more than 500/);
});

test('control characters and over-long names are cleaned', () => {
  const header = { receipt_id: '900000000101', purchase_date: '2026-11-20' };
  const raw = { items: [{ upc: '1', name: `Odd\u0000\nname ${'x'.repeat(300)}`, quantity: 1 }] };
  const name = normalizeReceipt(raw, header).line_items[0].name;
  assert.ok(name.length <= 200);
  assert.doesNotMatch(name, /\p{Cc}/u);
});
