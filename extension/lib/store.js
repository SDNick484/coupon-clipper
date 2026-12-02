// A tiny key/value wrapper over a chrome.storage area (or a test double with the same shape).
// The extension only ever uses chrome.storage.local. Nothing goes into chrome.storage.sync,
// which would copy it to the owner's other devices through their Google account.

export function createStore(area) {
  return {
    async get(key, fallback) {
      const found = await area.get(key);
      const value = found ? found[key] : undefined;
      return value === undefined || value === null ? fallback : value;
    },
    async set(key, value) {
      await area.set({ [key]: value });
    },
  };
}
