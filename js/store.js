// Per-browser storage. Every read and write is guarded: private windows and
// blocked site data make localStorage throw, and the app must still run.
const NS = 'charts.';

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
    try {
      localStorage.setItem(NS + key, JSON.stringify(value));
    } catch {
      /* storage unavailable: keep working in memory */
    }
    store.onSet?.(key, value);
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
