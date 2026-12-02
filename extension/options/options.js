// The options page (design 5.5). Settings go to chrome.storage.local only. The Access secret is
// never shown again after saving: leave the field empty to keep the stored one.

import { createStore } from '../lib/store.js';
import {
  loadSettings,
  saveSettings,
  serverOriginPattern,
  validateSettings,
} from '../lib/settings.js';

const store = createStore(chrome.storage.local);
const $ = (id) => document.getElementById(id);
const FIELDS = ['serverUrl', 'machine', 'accessClientId'];

function say(text, isError) {
  $('status').textContent = text;
  $('status').className = isError ? 'warn' : 'ok';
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
  });
  for (const field of FIELDS) $(`${field}-error`).textContent = '';
  if (!result.ok) {
    for (const [field, message] of Object.entries(result.errors)) {
      $(`${field}-error`).textContent = message;
    }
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
