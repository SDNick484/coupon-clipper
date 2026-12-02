import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shouldRunNow } from '../lib/schedule.js';

const NOW = Date.parse('2026-12-02T18:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3600_000).toISOString();

test('manual runs always start, even with automation off', () => {
  assert.equal(shouldRunNow('manual', { enabled: false, lastGoodRunAt: hoursAgo(0) }, NOW), true);
});

test('start-up runs only when the last good run is over 6 hours old or missing', () => {
  assert.equal(shouldRunNow('startup', { enabled: true, lastGoodRunAt: null }, NOW), true);
  assert.equal(shouldRunNow('startup', { enabled: true, lastGoodRunAt: hoursAgo(5) }, NOW), false);
  assert.equal(shouldRunNow('startup', { enabled: true, lastGoodRunAt: hoursAgo(7) }, NOW), true);
});

test('alarms run when the last good run is a little under a period old, so a slow run does not skip the next', () => {
  assert.equal(shouldRunNow('alarm', { enabled: true, lastGoodRunAt: hoursAgo(5.9) }, NOW), true);
  assert.equal(shouldRunNow('alarm', { enabled: true, lastGoodRunAt: hoursAgo(1) }, NOW), false);
});

test('automatic triggers do nothing while disabled', () => {
  assert.equal(shouldRunNow('alarm', { enabled: false, lastGoodRunAt: null }, NOW), false);
  assert.equal(shouldRunNow('startup', { enabled: false, lastGoodRunAt: null }, NOW), false);
});
