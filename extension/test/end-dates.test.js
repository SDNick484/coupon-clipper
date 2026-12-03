// An offer's end date is the whole calendar day it names (docs/safeway-api.md "Offer list").
// Synthetic data. The time zone is fixed through TZ, which Node re-reads when it is assigned.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { clipTargets } from '../lib/steps.js';
import { endOfLocalDayIso, normalizeOffer } from '../vendors/safeway-normalize.js';

const originalTz = process.env.TZ;
after(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

function inZone(zone, fn) {
  process.env.TZ = zone;
  fn();
}

// What the site sends for "Expires 12/2/2026": 19:00 UTC on that date, as a string.
const END_DATE = String(Date.parse('2026-12-02T19:00:00Z'));

function rawOffer(endDate = END_DATE) {
  return { offerId: '1000001', offerPgm: 'MF', status: 'U', ...(endDate === null ? {} : { endDate }) };
}

// A wall-clock time in the current zone to epoch ms.
function local(y, m, d, hh, mm, ss = 0) {
  return new Date(y, m - 1, d, hh, mm, ss).getTime();
}

test('an offer ending today is still a clip target at 23:00 local and not at 00:01 tomorrow', () => {
  for (const zone of ['America/Los_Angeles', 'UTC', 'Pacific/Auckland', 'America/New_York']) {
    inZone(zone, () => {
      const offers = [normalizeOffer(rawOffer())];
      const clippable = (nowMs) => clipTargets(offers, 'safeway', nowMs).length === 1;
      assert.ok(clippable(local(2026, 12, 2, 0, 0)), `${zone}: start of the day`);
      assert.ok(clippable(local(2026, 12, 2, 12, 0)), `${zone}: after the raw 19:00 UTC instant`);
      assert.ok(clippable(local(2026, 12, 2, 23, 0)), `${zone}: 23:00 local`);
      assert.ok(clippable(local(2026, 12, 2, 23, 59, 59)), `${zone}: last second`);
      assert.ok(!clippable(local(2026, 12, 3, 0, 1)), `${zone}: 00:01 local tomorrow`);
    });
  }
});

test('ends_at is 23:59:59.999 local on the date, with the offset in the Pacific zone', () => {
  inZone('America/Los_Angeles', () => {
    assert.equal(normalizeOffer(rawOffer()).ends_at, '2026-12-03T07:59:59.999Z'); // PST, UTC-8
    // In summer the same rule gives UTC-7.
    assert.equal(endOfLocalDayIso(Date.parse('2026-07-08T19:00:00Z')), '2026-07-09T06:59:59.999Z');
  });
  inZone('UTC', () => {
    assert.equal(normalizeOffer(rawOffer()).ends_at, '2026-12-02T23:59:59.999Z');
  });
});

test('the date is the UTC date of the value: the edge is midnight UTC', () => {
  inZone('UTC', () => {
    assert.equal(endOfLocalDayIso(Date.parse('2026-12-02T23:59:59.999Z')), '2026-12-02T23:59:59.999Z');
    assert.equal(endOfLocalDayIso(Date.parse('2026-12-03T00:00:00.000Z')), '2026-12-03T23:59:59.999Z');
  });
  inZone('America/Los_Angeles', () => {
    assert.equal(endOfLocalDayIso(Date.parse('2026-12-02T00:00:00.000Z')), '2026-12-03T07:59:59.999Z');
    assert.equal(endOfLocalDayIso(Date.parse('2026-12-02T23:59:59.999Z')), '2026-12-03T07:59:59.999Z');
  });
});

test('a missing, bad, or out-of-range end date leaves ends_at out', () => {
  for (const bad of [null, '', 'soon', '99999999999999999', '0']) {
    assert.equal('ends_at' in normalizeOffer(rawOffer(bad)), false, String(bad));
  }
});

test('an offer that ended yesterday is not a clip target', () => {
  inZone('America/Los_Angeles', () => {
    const offers = [normalizeOffer(rawOffer(String(Date.parse('2026-12-01T19:00:00Z'))))];
    assert.deepEqual(clipTargets(offers, 'safeway', local(2026, 12, 2, 0, 1)), []);
  });
});
