import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SAFEWAY_SESSION_URL, TAB_EDIT_ATTEMPTS, TAB_EDIT_RETRY_MS } from '../lib/constants.js';
import { withSafewayTab } from '../lib/session-tab.js';

// A chrome.* double. `tabs` are the safeway.com tabs the owner has open. A reload or an update
// with a url starts a navigation (status 'loading') and finishes it on the next tick, firing
// onUpdated the way Chrome does. Every call is logged in `calls`, and there is deliberately no
// `windows` API: any attempt to focus a window would throw.
function fakeChrome(tabs, { neverLoads = false } = {}) {
  const calls = [];
  const listeners = new Set();
  const replacedListeners = new Set();
  const removedListeners = new Set();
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
  // Chrome refuses every tab strip edit (create, update, remove) while the owner drags a tab.
  // chrome.busyEdits = n makes the next n edits fail that way, before they do anything.
  const edit = (api, name) => {
    if (api.busyEdits > 0) {
      api.busyEdits -= 1;
      calls.push(['busy', name]);
      throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
    }
  };
  const api = {
    calls,
    byId,
    busyEdits: 0,
    // What Chrome does on its own: swap a tab for a new one (prerendering), or close it. With
    // silent: true the tab is gone before Chrome's event reaches the extension.
    replace(oldId, newId) {
      const tab = byId.get(oldId);
      byId.delete(oldId);
      byId.set(newId, { ...tab, id: newId });
      for (const l of [...replacedListeners]) l(newId, oldId);
    },
    close(id, { silent = false } = {}) {
      byId.delete(id);
      if (!silent) for (const l of [...removedListeners]) l(id, { isWindowClosing: false });
    },
    listening: () => listeners.size + replacedListeners.size + removedListeners.size,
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
        edit(api, 'update');
        calls.push(['update', id, props]);
        navigate(id, props.url);
      },
      create: async (props) => {
        edit(api, 'create');
        calls.push(['create', props]);
        const tab = { id: nextId++, url: props.url, status: 'loading' };
        byId.set(tab.id, tab);
        navigate(tab.id);
        return tab;
      },
      remove: async (id) => {
        edit(api, 'remove');
        calls.push(['remove', id]);
        byId.delete(id);
      },
      onUpdated: {
        addListener: (l) => listeners.add(l),
        removeListener: (l) => listeners.delete(l),
      },
      onReplaced: {
        addListener: (l) => replacedListeners.add(l),
        removeListener: (l) => replacedListeners.delete(l),
      },
      onRemoved: {
        addListener: (l) => removedListeners.add(l),
        removeListener: (l) => removedListeners.delete(l),
      },
    },
    scripting: {
      executeScript: async ({ target }) => {
        if (!byId.has(target.tabId)) throw new Error(`No tab with id: ${target.tabId}.`);
        calls.push(['exec', target.tabId, byId.get(target.tabId).status]);
        return [{ result: 'done' }];
      },
    },
  };
  return api;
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

// While the owner drags a tab, Chrome refuses tab strip edits with "Tabs cannot be edited right
// now (user may be dragging a tab)". The edit did nothing, so it is safe to wait and ask again.

test('opening the session tab while the owner drags a tab waits and tries again', async () => {
  const chrome = fakeChrome([]);
  chrome.busyEdits = 2;
  const sleeps = [];
  const result = await withSafewayTab(chrome, async (exec) => exec(() => 1, []), opts(sleeps));
  assert.equal(result, 'done');
  assert.deepEqual(names(chrome), ['query', 'busy', 'busy', 'create', 'exec', 'remove']);
  assert.deepEqual(sleeps, [TAB_EDIT_RETRY_MS, TAB_EDIT_RETRY_MS, 5]);
});

test('sending a reused tab to the session page while the owner drags a tab waits and tries again', async () => {
  const chrome = fakeChrome([{ id: 8, url: 'https://www.safeway.com/account/purchases', status: 'complete' }]);
  chrome.busyEdits = 1;
  await withSafewayTab(chrome, async (exec) => exec(() => 1, []), opts());
  assert.deepEqual(names(chrome), ['query', 'busy', 'update', 'exec']);
  assert.deepEqual(chrome.calls.at(-1), ['exec', 8, 'complete']);
});

test("the run's own tab is still closed when the owner is dragging a tab at the end", async () => {
  const chrome = fakeChrome([]);
  await withSafewayTab(
    chrome,
    async (exec) => {
      await exec(() => 1, []);
      chrome.busyEdits = 3;
    },
    opts(),
  );
  assert.deepEqual(names(chrome).slice(-4), ['busy', 'busy', 'busy', 'remove']);
  assert.equal(chrome.byId.size, 0);
});

test('a tab strip that stays busy fails the run step after a bounded wait', async () => {
  const chrome = fakeChrome([]);
  chrome.busyEdits = Infinity;
  const sleeps = [];
  await assert.rejects(
    withSafewayTab(chrome, async () => 'unused', opts(sleeps)),
    /Tabs cannot be edited right now/,
  );
  assert.equal(names(chrome).filter((n) => n === 'busy').length, TAB_EDIT_ATTEMPTS);
  assert.equal(sleeps.length, TAB_EDIT_ATTEMPTS - 1);
  assert.equal(names(chrome).includes('create'), false);
});

test('nothing in the session tab module activates a tab or a window', async () => {
  const { readFileSync } = await import('node:fs');
  const text = readFileSync(new URL('../lib/session-tab.js', import.meta.url), 'utf8');
  assert.doesNotMatch(text, /active:\s*true|windows\.|\.focus\(|focused:\s*true/);
});

// A run is long (Target's backfill is up to 40 receipt details, a minute or more), and Chrome can
// swap the session tab for a new one or close it in that time. The run must keep going in a tab
// it can use, and say what happened, instead of failing every call with "No tab with id".

test('a session tab that Chrome replaces mid-run is followed to its new id, and closed afterwards', async () => {
  const chrome = fakeChrome([]);
  let events;
  const result = await withSafewayTab(
    chrome,
    async (exec) => {
      await exec(() => 1, []); // tab 100, opened by the run
      chrome.replace(100, 555);
      const after = await exec(() => 1, []);
      events = exec.takeEvents();
      return after;
    },
    opts(),
  );
  assert.equal(result, 'done');
  assert.deepEqual(chrome.calls.filter((c) => c[0] === 'exec').map((c) => c[1]), [100, 555]);
  assert.equal(chrome.byId.has(555), false); // the run opened it, so the run closes it
  assert.equal(events.length, 1);
  assert.match(events[0], /replaced the safeway\.com tab/);
  assert.equal(chrome.listening(), 0); // no listener left behind
});

test('a session tab closed mid-run is reopened once in the background, and the run carries on', async () => {
  const chrome = fakeChrome([{ id: 7, url: `${SAFEWAY_SESSION_URL}`, status: 'complete' }]);
  let events;
  const result = await withSafewayTab(
    chrome,
    async (exec) => {
      await exec(() => 1, []); // the owner's tab 7
      chrome.close(7);
      const after = await exec(() => 1, []);
      events = exec.takeEvents();
      return after;
    },
    opts(),
  );
  assert.equal(result, 'done');
  const created = chrome.calls.filter((c) => c[0] === 'create');
  assert.equal(created.length, 1);
  assert.equal(created[0][1].active, false);
  assert.deepEqual(chrome.calls.filter((c) => c[0] === 'exec').map((c) => c[1]), [7, 100]);
  assert.equal(chrome.byId.has(100), false); // the reopened tab is the run's, so it is closed
  assert.equal(events.length, 1);
  assert.match(events[0], /safeway\.com tab was closed/);
  assert.equal(chrome.listening(), 0);
});

test('a call that finds the tab already gone, before Chrome says so, reopens it and retries once', async () => {
  const chrome = fakeChrome([]);
  const result = await withSafewayTab(
    chrome,
    async (exec) => {
      await exec(() => 1, []);
      chrome.close(100, { silent: true });
      return exec(() => 1, []);
    },
    opts(),
  );
  assert.equal(result, 'done');
  assert.deepEqual(chrome.calls.filter((c) => c[0] === 'exec').map((c) => c[1]), [100, 101]);
});

test('a tab lost a second time stops the run with a message that says so', async () => {
  const chrome = fakeChrome([]);
  await assert.rejects(
    withSafewayTab(
      chrome,
      async (exec) => {
        await exec(() => 1, []);
        chrome.close(100);
        await exec(() => 1, []); // reopened as 101
        chrome.close(101);
        return exec(() => 1, []);
      },
      opts(),
    ),
    /safeway\.com tab was closed during the run/,
  );
  assert.equal(chrome.listening(), 0);
});
