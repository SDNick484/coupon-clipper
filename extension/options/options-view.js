// The per-store part of the options page (v2 design 5.2 and 5.6), as plain data: options.js
// renders it. Built from the vendor registry, so a new store gets its switch and label with no
// change here, and its own settings fields (`settingsFields`, Target's reserve slots) the same
// way. A store starts disabled unless its registry entry says otherwise (Safeway).

import { siteName } from '../lib/session-tab.js';
import { vendorSettings } from '../lib/settings.js';

export const ONE_MACHINE_HINT =
  'Turn each store on in one browser only. The server remembers the first account it sees at a store and refuses another.';
export const LABEL_HINT =
  'A short note for which account this is, for example "main account". It is sent to your server with each run. Never put a name or phone number in it.';

function domIds(id) {
  return { enabled: `vendor-${id}-enabled`, label: `vendor-${id}-label`, error: `vendor-${id}-error` };
}

function extraId(vendorId, key) {
  return `vendor-${vendorId}-${key}`;
}

function settingsFieldsOf(vendor) {
  return Array.isArray(vendor.settingsFields) ? vendor.settingsFields : [];
}

export function vendorFields(vendors, settings) {
  return vendors.map((vendor) => {
    const own = vendorSettings(settings, vendor);
    return {
      id: vendor.id,
      name: vendor.name,
      switchText: `Run at ${vendor.name} (sign in on ${siteName(vendor.origin)} yourself first)`,
      enabled: own.enabled,
      accountLabel: own.accountLabel,
      ids: domIds(vendor.id),
      // The store's own settings: one number input each.
      extras: settingsFieldsOf(vendor).map((field) => ({
        key: field.key,
        id: extraId(vendor.id, field.key),
        label: field.label,
        hint: field.hint,
        min: field.min,
        max: field.max,
        value: own[field.key],
      })),
    };
  });
}

// The form's values for every store, for validateSettings. read(domId) returns the element.
export function readVendorFields(vendors, read) {
  const out = {};
  for (const vendor of vendors) {
    const ids = domIds(vendor.id);
    out[vendor.id] = { enabled: Boolean(read(ids.enabled).checked), accountLabel: read(ids.label).value };
    for (const field of settingsFieldsOf(vendor)) out[vendor.id][field.key] = read(extraId(vendor.id, field.key)).value;
  }
  return out;
}

// validateSettings errors keyed `vendor:<id>`, to the element that shows each.
export function vendorErrorTargets(errors) {
  const out = [];
  for (const [key, message] of Object.entries(errors || {})) {
    if (key.startsWith('vendor:')) out.push({ id: domIds(key.slice(7)).error, message });
  }
  return out;
}
