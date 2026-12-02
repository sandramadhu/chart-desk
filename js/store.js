// Per-browser storage. Every read and write is guarded: private windows and
// blocked site data make localStorage throw, and the app must still run.
const NS = 'charts.';
// copies of what the relay serves, which can be fetched again (cleared first when storage is full)
const CACHED = /^(results\.|epsq\.|sweep\.|earningsCal$|rsScores$|index\.|extPre$|dateNews$|buypts$)/;

export const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(NS + key);
      return v == null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    const text = JSON.stringify(value);
    try {
      localStorage.setItem(NS + key, text);
    } catch (err) {
      // full: what can be fetched again goes (never settings, lists, drawings or books), and the save is tried again
      if (/quota/i.test(err?.name || '') || /quota|exceeded/i.test(err?.message || '')) {
        for (const k of store.keys()) if (CACHED.test(k) && k !== key) store.remove(k);
        try { localStorage.setItem(NS + key, text); } catch { /* still too big: in memory only */ }
      }
      /* storage unavailable: keep working in memory */
    }
    store.onSet?.(key, value);
  },
  remove(key) {
    try { localStorage.removeItem(NS + key); } catch { /* unavailable */ }
  },
  /** Every key under the namespace (without it). */
  keys() {
    try {
      return Object.keys(localStorage).filter((k) => k.startsWith(NS)).map((k) => k.slice(NS.length));
    } catch {
      return [];
    }
  },
  onSet: null,
};
