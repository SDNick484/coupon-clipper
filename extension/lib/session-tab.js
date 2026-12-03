// The Safeway session tab (design 5.4).
//
// Safeway's calls only work from a safeway.com page, so a run opens an inactive tab, lets the
// page refresh its own session from the owner's cookies, and runs the vendor's calls in that
// page. If the owner already has a safeway.com tab, it is used and left open, but it is first
// reloaded (or, if it is on another page, sent to the coupons page): a tab loaded before the
// extension started missed the site-header capture, an old tab can hold a stale page token
// (window.AB.userInfo.SWY_SHOP_TOKEN, set by the page on load), and the store ID is in local
// storage only on the coupons page. A tab this module opened is always closed again. It never
// focuses a tab or a window: tabs are created and updated with active: false and no call here
// touches window focus.
//
// The tab it opens is the coupons page, because that page's own offer call is where the
// extension sees the site's fixed request headers (lib/site-headers.js).

import { SAFEWAY_ORIGIN, SAFEWAY_SESSION_URL, SESSION_SETTLE_MS, TAB_LOAD_TIMEOUT_MS } from './constants.js';

// Resolves when the tab reports status 'complete'. With fresh: true the tab's current status is
// ignored and only a 'complete' event seen from now on counts, for a tab that is about to
// reload or navigate (its status still reads 'complete' until the navigation starts). Attach
// this before starting the navigation. The promise has cancel(), which stops waiting.
function waitForLoad(chromeApi, tabId, timeoutMs, { fresh = false } = {}) {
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
      () => done(reject, new Error('the safeway.com tab did not finish loading')),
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

function onCouponsPage(tab) {
  try {
    return new URL(tab.url || tab.pendingUrl || '').pathname === new URL(SAFEWAY_SESSION_URL).pathname;
  } catch {
    return false;
  }
}

// Reloads a reused tab, or sends it to the coupons page if it is on another page, and waits for
// it to finish loading. Never activates the tab or touches its window.
async function refreshExistingTab(chromeApi, tab, loadTimeoutMs) {
  const loaded = waitForLoad(chromeApi, tab.id, loadTimeoutMs, { fresh: true });
  try {
    if (onCouponsPage(tab)) await chromeApi.tabs.reload(tab.id);
    else await chromeApi.tabs.update(tab.id, { url: SAFEWAY_SESSION_URL, active: false });
  } catch (err) {
    loaded.cancel();
    throw err;
  }
  await loaded;
}

// Calls fn(exec), where exec(func, args) runs func in the tab's page (main world) and returns
// its result. The tab is closed afterwards if this call opened it.
export async function withSafewayTab(
  chromeApi,
  fn,
  { settleMs = SESSION_SETTLE_MS, loadTimeoutMs = TAB_LOAD_TIMEOUT_MS, sleep } = {},
) {
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const existing = await chromeApi.tabs.query({ url: `${SAFEWAY_ORIGIN}/*` });
  // Prefer a tab already on the coupons page, so the owner's other pages are left alone.
  const usable = existing.filter((t) => !t.discarded && t.status === 'complete');
  let tab = usable.find(onCouponsPage) || usable[0] || existing[0];
  let opened = false;
  if (!tab) {
    tab = await chromeApi.tabs.create({ url: SAFEWAY_SESSION_URL, active: false });
    opened = true;
    await waitForLoad(chromeApi, tab.id, loadTimeoutMs);
    await wait(settleMs);
  } else {
    await refreshExistingTab(chromeApi, tab, loadTimeoutMs);
    await wait(settleMs);
  }
  const tabId = tab.id;
  const exec = async (func, args) => {
    const frames = await chromeApi.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func,
      args,
    });
    return frames && frames[0] ? frames[0].result : undefined;
  };
  try {
    return await fn(exec);
  } finally {
    if (opened) {
      try {
        await chromeApi.tabs.remove(tabId);
      } catch {
        // The owner closed it already.
      }
    }
  }
}
