// A store's session tab (design 5.4, v2 design 5.2).
//
// A store's calls only work from one of its own pages, so a run opens an inactive tab on the
// adapter's sessionUrl, lets the page refresh its own session from the owner's cookies, and
// runs the vendor's calls in that page. If the owner already has a tab on the adapter's origin,
// it is used and left open, but it is first reloaded (or, if it is on another page, sent to the
// session page): a tab loaded before the extension started missed the site-header capture, an
// old tab can hold a stale page token (Safeway: window.AB.userInfo.SWY_SHOP_TOKEN, set by the
// page on load), and Safeway's store ID is in local storage only on its coupons page. A tab
// this module opened is always closed again. It never focuses a tab or a window: tabs are
// created and updated with active: false and no call here touches window focus.
//
// Safeway's session page is the coupons page, because that page's own offer call is where the
// extension sees the site's fixed request headers (lib/site-headers.js).

import { SESSION_SETTLE_MS, TAB_EDIT_ATTEMPTS, TAB_EDIT_RETRY_MS, TAB_LOAD_TIMEOUT_MS } from './constants.js';
import { SAFEWAY_ORIGIN, SAFEWAY_SESSION_URL } from '../vendors/safeway-site.js';

// "safeway.com" for https://www.safeway.com: how messages name a store's site.
export function siteName(origin) {
  try {
    return new URL(origin).hostname.replace(/^www\./, '');
  } catch {
    return String(origin);
  }
}

// Resolves when the tab reports status 'complete'. With fresh: true the tab's current status is
// ignored and only a 'complete' event seen from now on counts, for a tab that is about to
// reload or navigate (its status still reads 'complete' until the navigation starts). Attach
// this before starting the navigation. The promise has cancel(), which stops waiting.
function waitForLoad(chromeApi, tabId, timeoutMs, site, { fresh = false } = {}) {
  let cancel;
  const promise = new Promise((resolve, reject) => {
    const done = (fn, value) => {
      clearTimeout(timer);
      chromeApi.tabs.onUpdated.removeListener(listener);
      fn(value);
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') done(resolve);
    };
    const timer = setTimeout(
      () => done(reject, new Error(`the ${site} tab did not finish loading`)),
      timeoutMs,
    );
    cancel = () => done(resolve);
    chromeApi.tabs.onUpdated.addListener(listener);
    if (fresh) return;
    // The tab may have finished before the listener was attached.
    chromeApi.tabs.get(tabId).then(
      (tab) => {
        if (tab && tab.status === 'complete') done(resolve);
      },
      (err) => done(reject, err),
    );
  });
  promise.cancel = cancel;
  return promise;
}

function onSessionPage(tab, sessionUrl) {
  try {
    return new URL(tab.url || tab.pendingUrl || '').pathname === new URL(sessionUrl).pathname;
  } catch {
    return false;
  }
}

// While the owner drags a tab, Chrome refuses every tab strip edit (tabs.create, update, remove)
// with "Tabs cannot be edited right now (user may be dragging a tab)". The refused call did
// nothing, so it is safe to wait for the drag to end and ask again. Any other error, and a tab
// strip still busy after TAB_EDIT_ATTEMPTS tries, is thrown.
async function editTabs(wait, edit) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await edit();
    } catch (err) {
      const busy = /Tabs cannot be edited right now/i.test(String(err && err.message));
      if (!busy || attempt >= TAB_EDIT_ATTEMPTS) throw err;
      await wait(TAB_EDIT_RETRY_MS);
    }
  }
}

// Reloads a reused tab, or sends it to the session page if it is on another page, and waits for
// it to finish loading. Never activates the tab or touches its window.
async function refreshExistingTab(chromeApi, tab, { sessionUrl, site, loadTimeoutMs, wait }) {
  const loaded = waitForLoad(chromeApi, tab.id, loadTimeoutMs, site, { fresh: true });
  try {
    if (onSessionPage(tab, sessionUrl)) await chromeApi.tabs.reload(tab.id);
    else await editTabs(wait, () => chromeApi.tabs.update(tab.id, { url: sessionUrl, active: false }));
  } catch (err) {
    loaded.cancel();
    throw err;
  }
  await loaded;
}

// Calls fn(exec), where exec(func, args) runs func in the tab's page (main world) and returns
// its result. The tab is closed afterwards if this call opened it. vendor: an adapter (or any
// object) with `origin` and `sessionUrl`.
export async function withVendorTab(
  chromeApi,
  vendor,
  fn,
  { settleMs = SESSION_SETTLE_MS, loadTimeoutMs = TAB_LOAD_TIMEOUT_MS, sleep } = {},
) {
  const { origin, sessionUrl } = vendor;
  const site = siteName(origin);
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const existing = await chromeApi.tabs.query({ url: `${origin}/*` });
  // Prefer a tab already on the session page, so the owner's other pages are left alone.
  const usable = existing.filter((t) => !t.discarded && t.status === 'complete');
  let tab = usable.find((t) => onSessionPage(t, sessionUrl)) || usable[0] || existing[0];
  let opened = false;
  if (!tab) {
    tab = await editTabs(wait, () => chromeApi.tabs.create({ url: sessionUrl, active: false }));
    opened = true;
    await waitForLoad(chromeApi, tab.id, loadTimeoutMs, site);
    await wait(settleMs);
  } else {
    await refreshExistingTab(chromeApi, tab, { sessionUrl, site, loadTimeoutMs, wait });
    await wait(settleMs);
  }
  // A run can last minutes (Target's backfill), and the tab can go away under it: Chrome swaps a
  // tab for a new one with a new id (prerendering, chrome.tabs.onReplaced), or the tab is closed,
  // by the owner or by the browser. Follow a replacement; when the tab is gone, open the run's own
  // tab once and carry on. Each of these is noted in events (exec.takeEvents()) for the run's
  // record, so a live run says which one happened.
  let tabId = tab.id;
  let gone = false;
  let reopened = false;
  let events = [];
  const onReplaced = (addedTabId, removedTabId) => {
    if (removedTabId !== tabId) return;
    tabId = addedTabId;
    events.push(`Chrome replaced the ${site} tab during the run (a new tab id); the run followed it`);
  };
  const onRemoved = (removedTabId) => {
    if (removedTabId === tabId) gone = true;
  };
  chromeApi.tabs.onReplaced?.addListener(onReplaced);
  chromeApi.tabs.onRemoved?.addListener(onRemoved);

  const reopen = async () => {
    if (reopened) throw new Error(`the ${site} tab was closed during the run, twice; the run stopped`);
    reopened = true;
    const fresh = await editTabs(wait, () => chromeApi.tabs.create({ url: sessionUrl, active: false }));
    tabId = fresh.id;
    gone = false;
    opened = true; // the run's own tab now, so it is closed at the end
    await waitForLoad(chromeApi, tabId, loadTimeoutMs, site);
    await wait(settleMs);
    events.push(`the ${site} tab was closed during the run, so the run opened its own in the background and carried on`);
  };
  const run = async (func, args) => {
    const frames = await chromeApi.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func,
      args,
    });
    return frames && frames[0] ? frames[0].result : undefined;
  };
  const exec = async (func, args) => {
    if (gone) await reopen();
    try {
      return await run(func, args);
    } catch (err) {
      // "No tab with id" means the script never ran, so calling again in a new tab is safe. The
      // tab can be gone before Chrome's onRemoved event arrives.
      if (!/No tab with id/i.test(String(err && err.message))) throw err;
      await reopen();
      return run(func, args);
    }
  };
  exec.takeEvents = () => {
    const taken = events;
    events = [];
    return taken;
  };
  try {
    return await fn(exec);
  } finally {
    chromeApi.tabs.onReplaced?.removeListener(onReplaced);
    chromeApi.tabs.onRemoved?.removeListener(onRemoved);
    if (opened) {
      try {
        await editTabs(wait, () => chromeApi.tabs.remove(tabId));
      } catch {
        // The owner closed it already.
      }
    }
  }
}

// v1's name: the Safeway session tab.
export function withSafewayTab(chromeApi, fn, options) {
  return withVendorTab(chromeApi, { origin: SAFEWAY_ORIGIN, sessionUrl: SAFEWAY_SESSION_URL }, fn, options);
}
