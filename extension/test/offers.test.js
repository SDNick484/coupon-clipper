// Offer and clip-response normalizers (docs/safeway-api.md "Offer list" and "Clip"). Synthetic.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NormalizeError,
  epochToIso,
  isAlreadyClippedMessage,
  normalizeOffer,
  normalizeOfferList,
  parseClipResponse,
  safeMessage,
} from '../vendors/safeway-normalize.js';
import { fixture } from './helpers.js';

test('a gallery offer becomes the server offer shape, and the raw fields are dropped', (t) => {
  // ends_at is the end of the end date's day in the local zone (see test/end-dates.test.js), so
  // the zone is pinned here.
  const zone = process.env.TZ;
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  process.env.TZ = 'UTC';
  const { offers, warnings } = normalizeOfferList(fixture('offer-list.json'));
  assert.deepEqual(warnings, []);
  assert.deepEqual(offers[0], {
    offer_id: '1000001',
    program: 'MF',
    status: 'unclipped',
    program_type: 'ITEM_DISCOUNT',
    usage_type: 'O',
    name: 'Example Cola',
    brand: 'Example Cola',
    description: 'Save on any one Example Cola 12 pack.',
    category: 'Beverages',
    value_text: '$1.00 OFF',
    starts_at: '2025-11-01T00:00:00.000Z',
    ends_at: '2026-12-31T23:59:59.999Z',
  });
  const allowed = new Set([
    'offer_id', 'program', 'program_type', 'promo_type', 'promo_subtype', 'name', 'brand',
    'description', 'category', 'value_text', 'regular_price_cents', 'min_purchase_cents',
    'usage_type', 'continuity', 'starts_at', 'ends_at', 'status',
  ]);
  for (const offer of offers) {
    for (const key of Object.keys(offer)) assert.ok(allowed.has(key), `${offer.offer_id}.${key}`);
  }
});

test('subtypes, category fallback, price deals, continuity, and clipped status map as documented', () => {
  const byId = Object.fromEntries(normalizeOfferList(fixture('offer-list.json')).offers.map((o) => [o.offer_id, o]));
  assert.equal(byId['1000002'].program_type, 'WOD_OR_POD');
  assert.equal(byId['1000002'].promo_subtype, 'WOD');
  assert.equal(byId['1000002'].category, 'Special Offers');
  assert.equal(byId['1000002'].description, 'Valid in store. One per household.');
  assert.equal(byId['1000003'].promo_type, 'BASE');
  assert.equal(byId['1000003'].regular_price_cents, 999);
  assert.equal(byId['1000003'].value_text, '$7.89 Each');
  assert.deepEqual(byId['1000004'].continuity, { progress: 7.5, target: 20, units: 'USD' });
  assert.equal(byId['1000004'].status, 'clipped');
  assert.equal(byId['1000006'].program, 'GR');
});

test('an offer needs an ID, a program, and a known status', () => {
  assert.throws(() => normalizeOffer({ offerPgm: 'MF', status: 'U' }, 'bad id!'), NormalizeError);
  assert.equal(normalizeOffer({ offerPgm: 'MF', status: 'U' }, '1000010').offer_id, '1000010');
  assert.throws(() => normalizeOffer({ offerId: '1000011', status: 'U' }), /offerPgm/);
  assert.throws(() => normalizeOffer({ offerId: '1000012', offerPgm: '<b>', status: 'U' }), /offerPgm/);
  assert.throws(() => normalizeOffer({ offerId: '1000013', offerPgm: 'MF', status: 'X' }), /unknown status/);
});

test('bad optional fields are dropped rather than refused by the server', () => {
  const offer = normalizeOffer({
    offerId: '1000020',
    offerPgm: 'SC',
    status: 'U',
    offerProgramType: '<ITEM>',
    regularPrice: '-1.00',
    startDate: 'soon',
    endDate: '99999999999999999',
    continuity: { progressValue: 'x', targetValue: 20 },
    name: { nested: true },
    brand: 'x'.repeat(400),
  });
  assert.deepEqual(Object.keys(offer).sort(), ['brand', 'offer_id', 'program', 'status']);
  assert.equal(offer.brand.length, 300);
});

test('repeated offer IDs keep the first; a response without the gallery is an error', () => {
  const { offers } = normalizeOfferList({
    companionGalleryOffer: {
      a: { offerId: '1000030', offerPgm: 'MF', status: 'U' },
      b: { offerId: '1000030', offerPgm: 'SC', status: 'C' },
    },
  });
  assert.deepEqual(offers, [{ offer_id: '1000030', program: 'MF', status: 'unclipped' }]);
  assert.throws(() => normalizeOfferList({ offers: [] }), /unrecognized offer list/);
  assert.throws(() => normalizeOfferList(null), NormalizeError);
});

test('epoch milliseconds become UTC timestamps the server takes', () => {
  assert.equal(epochToIso('1798761599000'), '2026-12-31T23:59:59.000Z');
  assert.equal(epochToIso(1798761599000), '2026-12-31T23:59:59.000Z');
  assert.equal(epochToIso('12'), null);
  assert.equal(epochToIso('1.5e12'), null);
  assert.equal(epochToIso(''), null);
});

test('clip responses: a C item for the offer with status 1 is success, whatever the L item says', () => {
  const cOnly = (s1, id = '1000001') => ({ items: [{ clipType: 'C', itemId: id, itemType: 'MF', status: s1 }] });
  const withList = (s1, s2, id = '1000001') => ({
    items: [
      { clipType: 'C', itemId: id, itemType: 'MF', status: s1 },
      { clipType: 'L', itemId: id, itemType: 'MF', status: s2 },
    ],
  });
  assert.deepEqual(parseClipResponse(cOnly(1), '1000001'), { ok: true });
  assert.deepEqual(parseClipResponse(withList(1, 1), '1000001'), { ok: true });
  // A failed list echo does not decide a clip that succeeded.
  assert.deepEqual(parseClipResponse(withList(1, 0), '1000001'), { ok: true });
  assert.equal(parseClipResponse(cOnly(1, '1000002'), '1000001').ok, false);
  assert.equal(parseClipResponse(cOnly(0), '1000001').ok, false);
  assert.equal(parseClipResponse({ items: [] }, '1000001').ok, false);
  assert.equal(parseClipResponse(null, '1000001').ok, false);
  const refused = cOnly(0);
  refused.items[0].errorMsg = 'Offer limit reached for 1234567890';
  assert.deepEqual(parseClipResponse(refused, '1000001'), { ok: false, error: 'Offer limit reached for #' });
});

test('already-clipped messages are recognized', () => {
  assert.ok(isAlreadyClippedMessage('Offer has already been clipped'));
  assert.ok(isAlreadyClippedMessage('ALREADY ADDED'));
  assert.ok(!isAlreadyClippedMessage('Offer not found'));
  assert.ok(!isAlreadyClippedMessage(undefined));
});

test('safe messages are short, single-line, and mask long digit runs', () => {
  assert.equal(safeMessage('card 12345678901\nrefused'), 'card # refused');
  assert.equal(safeMessage('x'.repeat(500)).length, 200);
  assert.equal(safeMessage(null), null);
});
