import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SAFEWAY_SESSION_URL } from '../lib/constants.js';
import { withSafewayTab } from '../lib/session-tab.js';

// A chrome.* double. `tabs` are the safeway.com tabs the owner has open. A reload or an update
// with a url starts a navigation (status 'loading') and finishes it on the next tick, firing
// onUpdated the way Chrome does. Every call is logged in `calls`, and there is deliberately no
// `windows` API: any attempt to focus a window would throw.
function fakeChrome(tabs, { neverLoads = false } = {}) {
  const calls = [];
  const listeners = new Set();
  const byId = new Map(tabs.map((t) => [t.id, t]));
  const navigate = (id, url) => {
    const tab = byId.get(id);
    tab.status = 'loading';
    tab.discarded = false;
    if (url) tab.url = url;
    if (neverLoads) return;
    setTimeout(() => {
      tab.status = 'complete';
      for (const l of [...listeners]) l(id, { status: 'complete' }, tab);
    }, 0);
  };
  let nextId = 100;
  return {
    calls,
    byId,
    tabs: {
      query: async (q) => {
        calls.push(['query', q]);
        return [...byId.values()];
      },
      get: async (id) => byId.get(id),
      reload: async (id) => {
        calls.push(['reload', id]);
        navigate(id);
      },
      update: async (id, props) => {
        calls.push(['update', id, props]);
        navigate(id, props.url);
      },
      create: async (props) => {
        calls.push(['create', props]);
        const tab = { id: nextId++, url: props.url, status: 'loading' };
        byId.set(tab.id, tab);
        navigate(tab.id);
        return tab;
      },
      remove: async (id) => {
        calls.push(['remove', id]);
        byId.delete(id);
      },
      onUpdated: {
        addListener: (l) => listeners.add(l),
        removeListener: (l) => listeners.delete(l),
      },
    },
    scripting: {
      executeScript: async ({ target }) => {
        calls.push(['exec', target.tabId, byId.get(target.tabId).status]);
        return [{ result: 'done' }];
      },
    },
  };
}

const names = (chrome) => chrome.calls.map((c) => c[0]);
const opts = (sleeps = []) => ({ settleMs: 5, sleep: async (ms) => sleeps.push(ms) });

test('a reused tab on the coupons page is reloaded, without focus, before the run uses it', async () => {
  const chrome = fakeChrome([{ id: 7, url: `${SAFEWAY_SESSION_URL}?x=1`, status: 'complete' }]);
  const sleeps = [];
  const result = await withSafewayTab(chrome, async (exec) => exec(() => 1, []), opts(sleeps));
  assert.equal(result, 'done');
  assert.deepEqual(names(chrome), ['query', 'reload', 'exec']);
  assert.deepEqual(chrome.calls[1], ['reload', 7]);
  assert.deepEqual(chrome.calls[2], ['exec', 7, 'complete']); // used only after the reload finished
  assert.deepEqual(sleeps, [5]); // and settled
  assert.equal(chrome.byId.has(7), true); // left open
  assert.equal(chrome.calls.some((c) => c[0] === 'create' || c[0] === 'remove'), false);
});

test('a reused tab on another safeway.com page is sent to the coupons page in the background', async () => {
  const chrome = fakeChrome([{ id: 8, url: 'https://www.safeway.com/account/purchases', status: 'complete' }]);
  await withSafewayTab(chrome, async (exec) => exec(() => 1, []), opts());
  assert.deepEqual(chrome.calls[1], ['update', 8, { url: SAFEWAY_SESSION_URL, active: false }]);
  assert.equal(names(chrome).includes('reload'), false);
  assert.deepEqual(chrome.calls.at(-1), ['exec', 8, 'complete']);
  assert.equal(chrome.byId.get(8).url, SAFEWAY_SESSION_URL);
  assert.equal(chrome.byId.has(8), true);
});

test('a discarded tab is also brought up to date before use', async () => {
  const chrome = fakeChrome([{ id: 9, url: SAFEWAY_SESSION_URL, status: 'unloaded', discarded: true }]);
  await withSafewayTab(chrome, async (exec) => exec(() => 1, []), opts());
  assert.deepEqual(names(chrome), ['query', 'reload', 'exec']);
  assert.deepEqual(chrome.calls.at(-1), ['exec', 9, 'complete']);
});

test('with several tabs, the one already on the coupons page is used and the others are left alone', async () => {
  const chrome = fakeChrome([
    { id: 1, url: 'https://www.safeway.com/shop/cart', status: 'complete' },
    { id: 2, url: SAFEWAY_SESSION_URL, status: 'complete' },
  ]);
  await withSafewayTab(chrome, async (exec) => exec(() => 1, []), opts());
  assert.deepEqual(chrome.calls[1], ['reload', 2]);
  assert.equal(chrome.calls.some((c) => c[1] === 1 && c[0] !== 'query'), false);
});

test('with no safeway.com tab, one is opened inactive on the coupons page and closed afterwards', async () => {
  const chrome = fakeChrome([]);
  await withSafewayTab(chrome, async (exec) => exec(() => 1, []), opts());
  assert.deepEqual(chrome.calls[1], ['create', { url: SAFEWAY_SESSION_URL, active: false }]);
  assert.equal(names(chrome).at(-1), 'remove');
  assert.equal(names(chrome).includes('reload'), false);
});

test('a reused tab that never finishes loading fails the run step and is not closed', async () => {
  const chrome = fakeChrome([{ id: 7, url: SAFEWAY_SESSION_URL, status: 'complete' }], { neverLoads: true });
  await assert.rejects(
    withSafewayTab(chrome, async () => 'unused', { ...opts(), loadTimeoutMs: 20 }),
    /did not finish loading/,
  );
  assert.equal(chrome.byId.has(7), true);
  assert.equal(chrome.calls.some((c) => c[0] === 'exec'), false);
});

test('nothing in the session tab module activates a tab or a window', async () => {
  const { readFileSync } = await import('node:fs');
  const text = readFileSync(new URL('../lib/session-tab.js', import.meta.url), 'utf8');
  assert.doesNotMatch(text, /active:\s*true|windows\.|\.focus\(|focused:\s*true/);
});
