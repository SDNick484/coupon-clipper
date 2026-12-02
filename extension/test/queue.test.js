import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QUEUE_CAP } from '../lib/constants.js';
import { QUEUE_KEY, createQueue } from '../lib/queue.js';
import { createStore } from '../lib/store.js';
import { memoryArea } from './helpers.js';

const clip = (n) => ({
  type: 'clip_event',
  vendor: 'safeway',
  machine: 'laptop',
  event: { offer_id: String(n), clipped_at: '2026-12-02T18:00:00Z', result: 'ok' },
});

test('the offline queue is capped at 2,000 and drops the oldest first', async () => {
  assert.equal(QUEUE_CAP, 2000);
  const queue = createQueue(createStore(memoryArea()));
  assert.deepEqual(await queue.push(Array.from({ length: 1990 }, (_, i) => clip(i))), { dropped: 0 });
  const { dropped } = await queue.push(Array.from({ length: 20 }, (_, i) => clip(1990 + i)));
  assert.equal(dropped, 10);
  const items = await queue.items();
  assert.equal(items.length, 2000);
  assert.equal(items[0].event.offer_id, '10');
  assert.equal(items.at(-1).event.offer_id, '2009');
});

test('one push larger than the cap keeps only the newest items', async () => {
  const queue = createQueue(createStore(memoryArea()));
  const { dropped } = await queue.push(Array.from({ length: 2500 }, (_, i) => clip(i)));
  assert.equal(dropped, 500);
  assert.equal((await queue.items())[0].event.offer_id, '500');
});

test('removeFirst drops what was sent and keeps order', async () => {
  const queue = createQueue(createStore(memoryArea()));
  await queue.push([clip(1), clip(2), clip(3)]);
  await queue.removeFirst(2);
  assert.deepEqual((await queue.items()).map((i) => i.event.offer_id), ['3']);
});

test('corrupt storage reads as an empty queue and malformed items are ignored', async () => {
  const area = memoryArea();
  const store = createStore(area);
  const queue = createQueue(store);
  area.data[QUEUE_KEY] = 'not a list';
  assert.equal(await queue.size(), 0);
  await queue.push([{ type: 'bogus' }, clip(1)]);
  assert.equal(await queue.size(), 1);
});
