// The options page (design 5.5, v2 design 5.6). Settings go to chrome.storage.local only. The
// Access secret is never shown again after saving: leave the field empty to keep it. The store
// switches and account labels are built from the vendor registry (options-view.js).

import { createStore } from '../lib/store.js';
import {
  loadSettings,
  saveSettings,
  serverOriginPattern,
  validateSettings,
} from '../lib/settings.js';
import { VENDORS } from '../vendors/index.js';
import { LABEL_HINT, ONE_MACHINE_HINT, readVendorFields, vendorErrorTargets, vendorFields } from './options-view.js';

const store = createStore(chrome.storage.local);
const $ = (id) => document.getElementById(id);
const FIELDS = ['serverUrl', 'machine', 'accessClientId'];

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

function say(text, isError) {
  $('status').textContent = text;
  $('status').className = isError ? 'warn' : 'ok';
}

// One fieldset per store: its switch, the one-machine note, its account label, and its own
// settings fields.
function renderVendors(settings) {
  const fieldsets = vendorFields(VENDORS, settings).map((field) =>
    el('fieldset', {}, [
      el('legend', { textContent: field.name }),
      el('label', {}, [
        el('input', { id: field.ids.enabled, type: 'checkbox', checked: field.enabled }),
        ` ${field.switchText}`,
      ]),
      el('div', { className: 'hint', textContent: ONE_MACHINE_HINT }),
      el('label', { htmlFor: field.ids.label, textContent: 'Account label (optional)' }),
      el('input', { id: field.ids.label, type: 'text', value: field.accountLabel, autocomplete: 'off' }),
      el('div', { className: 'hint', textContent: LABEL_HINT }),
      ...field.extras.flatMap((extra) => [
        el('label', { htmlFor: extra.id, textContent: extra.label }),
        el('input', { id: extra.id, type: 'number', min: String(extra.min), max: String(extra.max), step: '1', value: String(extra.value) }),
        el('div', { className: 'hint', textContent: extra.hint }),
      ]),
      el('div', { className: 'field-error', id: field.ids.error }),
    ]),
  );
  $('vendors').replaceChildren(...fieldsets);
}

async function load() {
  const settings = await loadSettings(store);
  $('serverUrl').value = settings.serverUrl;
  $('machine').value = settings.machine;
  $('accessClientId').value = settings.accessClientId;
  $('accessClientSecret').value = '';
  $('enabled').checked = settings.enabled;
  $('secret-hint').textContent = settings.accessClientSecret
    ? 'A secret is saved. Leave this empty to keep it. Stored in this browser only (chrome.storage.local), never synced.'
    : 'Only needed away from the LAN. Stored in this browser only (chrome.storage.local), never synced.';
  renderVendors(settings);
}

$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const previous = await loadSettings(store);
  const typedSecret = $('accessClientSecret').value.trim();
  const result = validateSettings({
    serverUrl: $('serverUrl').value,
    machine: $('machine').value,
    accessClientId: $('accessClientId').value,
    accessClientSecret: typedSecret || previous.accessClientSecret,
    enabled: $('enabled').checked,
    vendors: { ...previous.vendors, ...readVendorFields(VENDORS, $) },
  }, VENDORS);
  for (const field of FIELDS) $(`${field}-error`).textContent = '';
  for (const field of vendorFields(VENDORS, previous)) $(field.ids.error).textContent = '';
  if (!result.ok) {
    for (const [field, message] of Object.entries(result.errors)) {
      if (FIELDS.includes(field)) $(`${field}-error`).textContent = message;
    }
    for (const target of vendorErrorTargets(result.errors)) $(target.id).textContent = target.message;
    say('Not saved. Fix the fields above.', true);
    return;
  }
  await saveSettings(store, result.settings);
  if (result.settings.serverUrl) {
    // chrome.permissions.request needs this click as its user gesture.
    const granted = await chrome.permissions.request({
      origins: [serverOriginPattern(result.settings.serverUrl)],
    });
    say(
      granted
        ? 'Saved.'
        : 'Saved, but the browser did not grant access to the server, so runs cannot reach it.',
      !granted,
    );
  } else {
    say('Saved.', false);
  }
  await load();
});

$('clear-token').addEventListener('click', async () => {
  const settings = await loadSettings(store);
  await saveSettings(store, { ...settings, accessClientId: '', accessClientSecret: '' });
  say('Token cleared.', false);
  await load();
});

void load();
