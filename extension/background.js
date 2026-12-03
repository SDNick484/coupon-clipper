// The service worker. Wires chrome.alarms, browser start-up, and the popup's "Run now" button
// to the vendor loop (lib/run.js runVendors). All listeners are registered at the top level, as
// MV3 requires. Everything store-specific comes from the vendor registry (vendors/index.js).

import { ALARM_RUN, ALARM_STARTUP, RUN_PERIOD_MINUTES, SITE_HEADERS_WAIT_MS } from './lib/constants.js';
import { createSaltCache } from './lib/fingerprint.js';
import { createQueue } from './lib/queue.js';
import { dueVendors, runVendors } from './lib/run.js';
import { createServerClient } from './lib/server-client.js';
import { withVendorTab } from './lib/session-tab.js';
import { enabledVendors, loadSettings, missingSettings, serverOriginPattern } from './lib/settings.js';
import { createSiteHeaderCapture } from './lib/site-headers.js';
import { badgeView, createState, stateKeyFor } from './lib/state.js';
import { createStore } from './lib/store.js';
import { VENDORS } from './vendors/index.js';

const store = createStore(chrome.storage.local);
const queue = createQueue(store);
const states = new Map(VENDORS.map((vendor) => [vendor.id, createState(store, stateKeyFor(vendor.id))]));
const stateFor = (id) => states.get(id);
// Each store's fixed site headers, seen in the page's own requests. Observe only: nothing is
// blocked or changed. Kept in chrome.storage.session (memory only) so a restarted worker has them.
const sessionStore = createStore(chrome.storage.session);
const siteHeaders = new Map(
  VENDORS.filter((vendor) => vendor.siteHeaders).map((vendor) => [
    vendor.id,
    createSiteHeaderCapture({ store: sessionStore, spec: vendor.siteHeaders }),
  ]),
);
let running = false;

// The badge over every enabled store: "!" when any needs the owner, naming the store.
async function refreshBadge() {
  const settings = await loadSettings(store);
  const entries = [];
  for (const vendor of enabledVendors(settings, VENDORS)) {
    entries.push({ name: vendor.name, state: await stateFor(vendor.id).read() });
  }
  const { text, title } = badgeView(entries);
  chrome.action.setBadgeText({ text });
  if (text) chrome.action.setBadgeBackgroundColor({ color: '#b3261e' });
  chrome.action.setTitle({ title });
}

async function ensureAlarm() {
  if (!(await chrome.alarms.get(ALARM_RUN))) {
    chrome.alarms.create(ALARM_RUN, { delayInMinutes: 5, periodInMinutes: RUN_PERIOD_MINUTES });
  }
}

async function recordOutcome(vendors, outcome, detail) {
  for (const vendor of vendors) {
    await stateFor(vendor.id).update((s) => ({
      ...s,
      lastOutcome: { at: new Date().toISOString(), outcome, detail },
    }));
  }
}

function withAdapterFor(vendor) {
  const capture = siteHeaders.get(vendor.id);
  return (fn) =>
    withVendorTab(chrome, vendor, (exec) => {
      const adapter = vendor.createAdapter({
        exec,
        siteHeaders: capture ? () => capture.get({ waitMs: SITE_HEADERS_WAIT_MS }) : async () => null,
      });
      // What happened to the session tab mid-run, for the run record (lib/run.js).
      adapter.takeTabEvents = () => exec.takeEvents();
      return fn(adapter);
    });
}

async function startRun(trigger) {
  if (running) return { started: false, reason: 'a run is already going' };
  const settings = await loadSettings(store);
  const vendors = await dueVendors({ settings, vendors: VENDORS, stateFor, trigger, nowMs: Date.now() });
  if (vendors.length === 0) return { started: false, reason: 'not due' };
  running = true;
  try {
    if (missingSettings(settings).length === 0) {
      const granted = await chrome.permissions.contains({
        origins: [serverOriginPattern(settings.serverUrl)],
      });
      if (!granted) {
        await recordOutcome(vendors, 'not_configured', 'Grant access to the server in options');
        return { started: false, reason: 'server access not granted' };
      }
    }
    const server = createServerClient({
      baseUrl: settings.serverUrl,
      accessClientId: settings.accessClientId,
      accessClientSecret: settings.accessClientSecret,
    });
    await runVendors({
      settings,
      vendors,
      server,
      salts: createSaltCache({ store, server, serverUrl: settings.serverUrl }),
      queue,
      stateFor,
      withAdapterFor,
      now: () => new Date(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      random: Math.random,
      version: chrome.runtime.getManifest().version,
    });
    return { started: true };
  } catch (err) {
    console.error('coupon-clipper: run crashed', err);
    for (const vendor of vendors) await stateFor(vendor.id).update((s) => ({ ...s, running: null, live: null }));
    await recordOutcome(vendors, 'crashed', String(err && err.message ? err.message : err).slice(0, 200));
    return { started: false, reason: 'the run crashed' };
  } finally {
    running = false;
    await refreshBadge();
  }
}

for (const capture of siteHeaders.values()) {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      capture.observe(details);
    },
    { urls: capture.urls },
    ['requestHeaders'],
  );
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_RUN) void startRun('alarm');
  else if (alarm.name === ALARM_STARTUP) void startRun('startup');
});

chrome.runtime.onInstalled.addListener(() => {
  void ensureAlarm();
});

chrome.runtime.onStartup.addListener(() => {
  void ensureAlarm();
  chrome.alarms.create(ALARM_STARTUP, { delayInMinutes: 1 });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !message || message.type !== 'run-now') return false;
  startRun('manual').then(sendResponse);
  return true;
});

// A store switched on or off in options changes what the badge covers.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) void refreshBadge();
});

// Every time the worker starts: make sure the periodic alarm exists, drop a "running" mark left
// by a worker that was killed mid-run, and restore the badge (it does not survive a restart).
void ensureAlarm();
void Promise.all([...states.values()].map((state) => state.update((s) => ({ ...s, running: null, live: null })))).then(
  refreshBadge,
);
