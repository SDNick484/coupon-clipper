// Target's order history, offer grid, and saved-offer normalizers. All data is synthetic
// (fixtures/target-*.json).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NormalizeError,
  PROGRAM_BONUS,
  PROGRAM_COUPON,
  PROGRAM_OTHER,
  decodeEntities,
  endOfDayIso,
  guestIdFrom,
  minPurchaseCents,
  normalizeLine,
  normalizeOnlineOrder,
  normalizeOrderHeader,
  normalizeStoreReceipt,
  normalizeTargetOffer,
  offerPageFrom,
  orderListFrom,
  parsePlacedDate,
  redeemedCountsFrom,
  savedOffersFrom,
} from '../vendors/target-normalize.js';
import { fixture } from './helpers.js';

const LA = { timeZone: 'America/Los_Angeles' };
const SENSITIVE = [
  'SYNTHETIC-GUEST', 'Alex Sample', '1 Example Way', 'Exampleville', 'ZZ-CARD', '555-0100', 'P-9999', 'cardholder',
];

function storeReceipt() {
  const list = orderListFrom(fixture('target-order-history-store.json'));
  const header = normalizeOrderHeader(list.orders[1], 'store', LA);
  return { header, receipt: normalizeStoreReceipt(fixture('target-receipt-detail-9002.json'), header, LA) };
}

test('a store receipt becomes the server shape: TCIN, DPCI, department, cents, no UPC', () => {
  const { receipt } = storeReceipt();
  assert.deepEqual(receipt, {
    receipt_id: '9999-0001-0001-9002',
    purchase_date: '2026-11-20', // 02:30 UTC on the 21st, in store-local time
    purchase_time: '18:30',
    store_id: '9999',
    final_total_cents: 3076,
    item_count: 4,
    regular_total_cents: 3376,
    tax_cents: 255,
    discount_total_cents: 300,
    line_items: [
      {
        tcin: '90000001', dpci: '999-01-0001', name: 'Example Toy Blocks & Bricks', quantity: 2, weight_item: false,
        department: 'TOYS',
        regular_price_cents: 1499, regular_total_cents: 2998,
        reduced_price_cents: 1299, reduced_total_cents: 2598,
        discount_cents: 200, discount_total_cents: 400,
      },
      {
        tcin: '90000002', dpci: '999-02-0002', name: 'Example Dish Soap 20 oz', quantity: 1, weight_item: false,
        department: 'Household Cleaning', // product_type_name is absent, so merchandise_type_name
        regular_price_cents: 399, regular_total_cents: 399,
        reduced_price_cents: 399, reduced_total_cents: 399,
      },
      {
        tcin: '90000003', name: 'Example Shampoo 12 oz', quantity: 1, weight_item: false,
        regular_price_cents: 179, regular_total_cents: 179,
        reduced_price_cents: 179, reduced_total_cents: 179,
      },
    ],
  });
  for (const line of receipt.line_items) assert.equal('upc' in line, false);
});

test('addresses, payments, the guest ID, and every unnamed field never reach the output', () => {
  const { receipt } = storeReceipt();
  const text = JSON.stringify(receipt);
  for (const value of SENSITIVE) assert.ok(!text.includes(value), value);
  for (const key of ['addresses', 'payments', 'guest_id', 'adjustments', 'saved_cartwheel_discount']) {
    assert.ok(!text.includes(key), key);
  }
  // The raw detail does carry them: the test would be vacuous otherwise.
  const raw = JSON.stringify(fixture('target-receipt-detail-9002.json'));
  for (const value of SENSITIVE) assert.ok(raw.includes(value), `fixture has ${value}`);
});

test('a line that is not a regular item is left out, and a detail with no lines is an empty receipt', () => {
  const { receipt } = storeReceipt();
  assert.ok(!receipt.line_items.some((l) => l.tcin === '90000099'), 'the bag fee');
  const empty = normalizeStoreReceipt({ packages: [] }, { receipt_id: 'r-1', purchase_date: '2026-11-10' });
  assert.deepEqual(empty, { receipt_id: 'r-1', purchase_date: '2026-11-10', item_count: 0, line_items: [] });
});

test('a response that is not a receipt detail, or is for another receipt, is refused', () => {
  const header = { receipt_id: '9999-0001-0001-9002', purchase_date: '2026-11-20' };
  for (const json of [null, [], {}, { packages: {} }, 'html']) {
    assert.throws(() => normalizeStoreReceipt(json, header), /unrecognized receipt detail response/);
  }
  assert.throws(
    () => normalizeStoreReceipt({ ...fixture('target-receipt-detail-9002.json'), store_receipt_id: '9999-0001-0001-0000' }, header),
    /another receipt/,
  );
  assert.throws(() => normalizeStoreReceipt({ packages: [] }, {}), NormalizeError);
});

test('a broken line names the receipt and the line', () => {
  const header = { receipt_id: 'r-1', purchase_date: '2026-11-10' };
  const json = { packages: [{ order_lines: [{ item: { tcin: '90000001' } }] }] };
  assert.throws(() => normalizeStoreReceipt(json, header), /receipt r-1: line 1: missing or invalid quantity/);
  assert.throws(() => normalizeLine({ quantity: 1 }, 0, { withPrices: true }), /no item/);
  assert.throws(() => normalizeLine('x', 0, { withPrices: true }), /not an object/);
});

test('money is integer cents from decimal strings, and a price absent stays absent', () => {
  const raw = { quantity: 3, item: { tcin: '90000001', description: 'Example', unit_price: '0.99', list_price: '$1.10' } };
  const line = normalizeLine(raw, 0, { withPrices: true });
  assert.equal(line.reduced_price_cents, 99);
  assert.equal(line.reduced_total_cents, 297);
  assert.equal(line.regular_total_cents, 330);
  assert.equal(line.discount_cents, 11);
  const bare = normalizeLine({ quantity: 1, item: { tcin: '90000001', description: 'Example' } }, 0, { withPrices: true });
  assert.deepEqual(Object.keys(bare), ['tcin', 'name', 'quantity', 'weight_item']);
});

test('descriptions are decoded once and capped, and a missing one gets the placeholder name', () => {
  assert.equal(decodeEntities('Tom &amp; Jerry &#8482; &lt;b&gt; &#x41; &unknown; &#0;'), 'Tom & Jerry ™ <b> A &unknown; &#0;');
  assert.equal(decodeEntities('&amp;lt;'), '&lt;');
  const named = normalizeLine({ quantity: 1, item: { tcin: '90000001' } }, 0, { withPrices: false });
  assert.equal(named.name, 'Item name not found');
  const long = normalizeLine({ quantity: 1, item: { description: 'x'.repeat(500) } }, 0, { withPrices: false });
  assert.equal(long.name.length, 200);
});

test('purchase dates: digits as written, UTC converted to the store zone, a date alone has no time', () => {
  assert.deepEqual(parsePlacedDate('2026-11-28T10:15:00-08:00'), { date: '2026-11-28', time: '10:15' });
  assert.deepEqual(parsePlacedDate('2026-11-28T10:15:00'), { date: '2026-11-28', time: '10:15' });
  assert.deepEqual(parsePlacedDate('2026-11-21T02:30:00Z', LA), { date: '2026-11-20', time: '18:30' });
  assert.deepEqual(parsePlacedDate('2026-11-21T02:30:00.000Z', { timeZone: 'UTC' }), { date: '2026-11-21', time: '02:30' });
  assert.deepEqual(parsePlacedDate('2026-11-10'), { date: '2026-11-10', time: null });
  for (const bad of [undefined, null, 5, '', 'yesterday', '2026-13-40', '11/20/2026']) {
    assert.deepEqual(parsePlacedDate(bad), { date: null, time: null }, String(bad));
  }
});

test('an order list entry needs a usable receipt ID and date', () => {
  const list = orderListFrom(fixture('target-order-history-store.json'));
  assert.equal(list.orders.length, 3);
  assert.equal(list.totalPages, 1);
  assert.deepEqual(normalizeOrderHeader(list.orders[2], 'store'), {
    receipt_id: '9999-0001-0001-9001', purchase_date: '2026-11-10', store_id: '9999', final_total_cents: 500,
  });
  assert.throws(() => normalizeOrderHeader({ placed_date: '2026-11-10' }, 'store'), /no usable id/);
  assert.throws(() => normalizeOrderHeader({ store_receipt_id: 'r-1' }, 'store'), /missing or invalid date/);
  assert.throws(() => normalizeOrderHeader({ store_receipt_id: 'bad id', placed_date: '2026-11-10' }, 'store'), /no usable id/);
  assert.throws(() => normalizeOrderHeader(null), /not an object/);
  for (const json of [null, [], {}, { orders: {} }]) assert.throws(() => orderListFrom(json), /unrecognized order list response/);
});

test('an online order comes whole from its list entry: TCIN and quantity, no prices, no store', () => {
  const list = orderListFrom(fixture('target-order-history-online.json'));
  const order = normalizeOnlineOrder(list.orders[0], LA);
  assert.deepEqual(order, {
    receipt_id: 'online-990000000001',
    purchase_date: '2026-11-25',
    purchase_time: '09:00',
    final_total_cents: 1998,
    item_count: 2,
    line_items: [{ tcin: '90000004', name: 'Example Tom & Jerry Puzzle™', quantity: 2, weight_item: false }],
  });
  assert.equal(normalizeOnlineOrder(list.orders[1], LA), null, 'every line cancelled');
  assert.throws(() => normalizeOnlineOrder(list.orders[2], LA), /no usable id/);
  assert.throws(
    () => normalizeOnlineOrder({ order_number: '990000000003', placed_date: '2026-11-10' }),
    /no order lines/,
  );
});

test('the guest ID is found wherever the response puts it, within a short bound, or is null', () => {
  assert.equal(guestIdFrom(fixture('target-order-history-store.json')), 'SYNTHETIC-GUEST-0001');
  assert.equal(guestIdFrom({ orders: [{ guest_id: ' g-1 ' }] }), 'g-1');
  assert.equal(guestIdFrom({ a: { b: { c: { d: { guest_id: 'too deep' } } } } }), null);
  assert.equal(guestIdFrom({ guest_id: '' }), null);
  assert.equal(guestIdFrom({ guest_id: 5 }), null);
  assert.equal(guestIdFrom(null), null);
  assert.equal(guestIdFrom(fixture('target-order-history-online.json')), null);
});

// ---- Offers and the saved list -------------------------------------------------------

function gridOffers() {
  return [...offerPageFrom(fixture('target-offer-grid-page1.json')).offers, ...offerPageFrom(fixture('target-offer-grid-page2.json')).offers];
}

test('an offer becomes the server shape: program from "Coupon:" or "Bonus:", value text, spend threshold, limits', () => {
  const offers = gridOffers().map((raw) => normalizeTargetOffer(raw, LA));
  assert.deepEqual(offers[0], {
    offer_id: '800000001',
    program: PROGRAM_COUPON,
    status: 'unclipped',
    name: '$3 off',
    description: 'Save $3.00 ONE Example Brand cereal 12 oz',
    value_text: '$3 off',
    ends_at: '2026-12-10T07:59:59.000Z',
    auto_applied: false,
    redemption_limit: 1,
  });
  assert.equal(offers[1].program, PROGRAM_BONUS);
  assert.equal(offers[1].min_purchase_cents, 5000, '"when you spend $50"');
  assert.equal(offers[2].status, 'clipped', 'added is saved');
  assert.equal(offers[3].auto_applied, true);
  assert.equal(offers[4], null, 'an offer that is not active is left out');
  assert.equal(offers[5].program, PROGRAM_OTHER, 'neither "Coupon:" nor "Bonus:": never saved');
  assert.equal(offers[6].is_storewide, false);
  assert.equal(offers[6].redemption_limit, 2);
  assert.equal(offers[6].description, '30% off ONE Example Brand lamp & shade');
  // Only named fields: no URL, tactic, personalization, or anything else.
  for (const offer of offers.filter(Boolean)) {
    for (const key of Object.keys(offer)) {
      assert.ok(['offer_id', 'program', 'status', 'name', 'description', 'value_text', 'min_purchase_cents', 'ends_at',
        'is_storewide', 'auto_applied', 'redemption_limit'].includes(key), key);
    }
  }
});

test('an offer with no usable ID is refused; odd values are dropped, not guessed', () => {
  assert.throws(() => normalizeTargetOffer({ offer_status: 'active' }), NormalizeError);
  assert.throws(() => normalizeTargetOffer({ id: 'bad id!', offer_status: 'active' }), NormalizeError);
  assert.throws(() => normalizeTargetOffer('nope'), NormalizeError);
  const odd = normalizeTargetOffer({
    id: 800000010,
    offer_status: 'ACTIVE',
    redemption_limit: -1,
    auto_applied: 'yes',
    expiration_date: 'soon',
    expiration_time: 1765353599,
  });
  assert.deepEqual(odd, { offer_id: '800000010', program: PROGRAM_OTHER, status: 'unclipped', ends_at: '2025-12-10T07:59:59.000Z' });
});

test('the spend threshold and the end of the offer day', () => {
  assert.equal(minPurchaseCents({ offer_description: '$10 off when you spend $40 or more on toys' }), 4000);
  assert.equal(minPurchaseCents({ value: 'Spend at least $1,000.50' }), 100050);
  assert.equal(minPurchaseCents({ offer_description: 'Save $3.00 ONE Example Brand cereal' }), null);
  assert.equal(endOfDayIso('2026-12-09', 'America/Los_Angeles'), '2026-12-10T07:59:59.000Z');
  assert.equal(endOfDayIso('2026-07-09', 'America/Los_Angeles'), '2026-07-10T06:59:59.000Z');
  assert.equal(endOfDayIso('2026-12-09', 'UTC'), '2026-12-09T23:59:59.000Z');
  assert.equal(endOfDayIso('2026-02-30', 'UTC'), null);
  assert.equal(endOfDayIso(20261209, 'UTC'), null);
});

test('an offer grid page: the circle offers, the next token, and nothing else', () => {
  const first = offerPageFrom(fixture('target-offer-grid-page1.json'));
  assert.equal(first.offers.length, 4);
  assert.equal(first.nextToken, 'synthetic-token-2');
  assert.equal(first.total, 7);
  assert.equal(offerPageFrom(fixture('target-offer-grid-page2.json')).nextToken, null);
  assert.throws(() => offerPageFrom({ data: {} }), NormalizeError);
  assert.throws(() => offerPageFrom(null), NormalizeError);
});

test('the saved list: the cap from user_meta_data, slots in use, and saved IDs only', () => {
  const saved = savedOffersFrom(fixture('target-saved-offers.json'));
  assert.deepEqual(saved, { slots: 75, filled: 2, saved: ['800000003', '800000090'] });
  assert.doesNotMatch(JSON.stringify(saved), /SYNTHETIC-GUEST|Alex Sample/);
  // The cap is the account's own number, never a default of 75.
  assert.deepEqual(savedOffersFrom([{ offers: [], user_meta_data: { total_earned_slots: 40, total_filled_slots: 0 } }]), {
    slots: 40,
    filled: 0,
    saved: [],
  });
  // No cap in the response is null; no filled count is the number saved; unsaved entries and bad IDs are skipped.
  assert.deepEqual(
    savedOffersFrom([{ offers: [{ offer_id: '1' }, { offer_id: '2', added: false }, { offer_id: 'bad id' }, { offer_id: '1' }] }]),
    { slots: null, filled: 1, saved: ['1'] },
  );
  assert.throws(() => savedOffersFrom([]), NormalizeError);
  assert.throws(() => savedOffersFrom('x'), NormalizeError);
});

test('redeemed counts: offer ID to uses spent, only for listed offers with a usable count', () => {
  const counts = redeemedCountsFrom(fixture('target-saved-offers.json'));
  assert.deepEqual([...counts], [['800000003', 1], ['800000090', 0]]);
  assert.deepEqual(
    [...redeemedCountsFrom([{ offers: [{ offer_id: '1', redeemed_count: -1 }, { offer_id: '2', redeemed_count: '3' }, { offer_id: '3' }, { offer_id: 'bad id', redeemed_count: 1 }] }])],
    [['2', 3]],
  );
  for (const odd of [null, [], 'x', [{}], [{ offers: 'no' }]]) assert.equal(redeemedCountsFrom(odd).size, 0);
});
