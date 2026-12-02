// Reading Safeway's fixed site headers from the page's own requests. Synthetic values only.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SITE_HEADERS_KEY, createSiteHeaderCapture, pickSiteHeaders } from '../lib/site-headers.js';
import { createStore } from '../lib/store.js';
import { memoryArea } from './helpers.js';

const request = [
  { name: 'Accept', value: 'application/json' },
  { name: 'x-swy_version', value: '1.0' },
  { name: 'X-SWY_BANNER', value: 'safeway' },
  { name: 'X-SWY_API_KEY', value: 'k0000' },
  { name: 'x-ibm-client-id', value: 'id-0000' },
  { name: 'X-IBM-Client-Secret', value: 'secret-0000' },
  { name: 'SWY_SSO_TOKEN', value: 'eyJ.synthetic.token' },
  { name: 'X-swyConsumerDirectoryPro', value: 'eyJ.synthetic.token' },
  { name: 'Cookie', value: 'session=synthetic' },
];
const expected = {
  'X-SWY_VERSION': '1.0',
  'X-SWY_BANNER': 'safeway',
  'X-SWY_API_KEY': 'k0000',
  'X-IBM-Client-Id': 'id-0000',
  'X-IBM-Client-Secret': 'secret-0000',
};

test('only the five fixed site headers are kept; the token and cookies are never captured', () => {
  assert.deepEqual(pickSiteHeaders(request), expected);
});

test('a request without all three of the key, client ID, and secret is ignored', () => {
  assert.equal(pickSiteHeaders(request.filter((h) => h.name !== 'X-IBM-Client-Secret')), null);
  assert.equal(pickSiteHeaders([{ name: 'X-SWY_API_KEY', value: 'bad value\n' }]), null);
  assert.equal(pickSiteHeaders(undefined), null);
});

test('observed headers are stored in session storage and returned as a copy', async () => {
  const area = memoryArea();
  const capture = createSiteHeaderCapture({ store: createStore(area) });
  assert.equal(await capture.get(), null);
  capture.observe({ url: 'https://www.safeway.com/abs/pub/xapi/offers/x', requestHeaders: request });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(area.data[SITE_HEADERS_KEY], expected);
  const got = await capture.get();
  got['X-SWY_API_KEY'] = 'changed';
  assert.deepEqual(await capture.get(), expected);
  assert.doesNotMatch(JSON.stringify(area.data), /eyJ|session=/);
});

test('a restarted worker reads them back from session storage', async () => {
  const area = memoryArea();
  area.data[SITE_HEADERS_KEY] = expected;
  const capture = createSiteHeaderCapture({ store: createStore(area) });
  assert.deepEqual(await capture.get(), expected);
  area.data[SITE_HEADERS_KEY] = { 'X-SWY_API_KEY': 'k0000', Evil: 'x' };
  const other = createSiteHeaderCapture({ store: createStore(area) });
  assert.equal(await other.get(), null);
});

test('get waits for the page to make a call, or gives up after waitMs', async () => {
  const timers = [];
  const capture = createSiteHeaderCapture({
    store: createStore(memoryArea()),
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: () => {},
  });
  const waiting = capture.get({ waitMs: 15000 });
  await new Promise((resolve) => setImmediate(resolve));
  capture.observe({ requestHeaders: request });
  assert.deepEqual(await waiting, expected);

  const quiet = createSiteHeaderCapture({
    store: createStore(memoryArea()),
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return 0;
    },
    clearTimer: () => {},
  });
  const giving = quiet.get({ waitMs: 15000 });
  await new Promise((resolve) => setImmediate(resolve));
  timers.at(-1).fn();
  assert.equal(await giving, null);
  assert.equal(timers.at(-1).ms, 15000);
});
