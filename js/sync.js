// Your setup on every device: settings, watchlists, drawings, scanner filters and recent symbols are kept on the
// relay (relay/worker.js /prefs) as well as in this browser. Each item carries the time it last changed; the latest
// change wins, item by item. The relay address and access key, and this device's panel width, stay on this device.
import { store } from './store.js';

const LOCAL_SETTINGS = ['accessKey', 'relayUrl', 'source', 'live', 'panelW', 'panel', 'splitFrac'];
const synced = (k) => k === 'settings' || k === 'scan' || k === 'magnet' || k === 'books.seen'
  || /^lists\.[a-z]+$/.test(k) || /^recent\.[a-z]+$/.test(k) || /^drawings\./.test(k);
const META = 'sync.meta'; // key -> time of its last change here (or of the copy taken from the relay)

let api = null; // { get(path), post(path, body) }
let onChange = null; // (keys) => apply what another device changed
let applying = false;
let pushTimer = null;
let pullTimer = null;
let listening = false;
const dirty = new Set();
export const syncState = { at: 0, error: null, pending: 0 };

const meta = () => store.get(META, {});
function setMeta(m) { applying = true; store.set(META, m); applying = false; }
const forRelay = (k, v) => {
  if (k !== 'settings' || !v) return v;
  const out = { ...v };
  for (const x of LOCAL_SETTINGS) delete out[x];
  return out;
};

store.onSet = (key) => {
  if (applying || !synced(key)) return;
  const m = meta();
  m[key] = Date.now();
  setMeta(m);
  dirty.add(key);
  syncState.pending = dirty.size;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(push, 2500);
};

/** Start syncing with this relay; waits (at most ~3 s) for the first pull so the page opens with your setup. */
export async function startSync(relay, apply) {
  api = relay;
  onChange = apply;
  // items saved before syncing existed count as old: what the relay holds wins, anything it lacks goes up
  const m = meta();
  let first = false;
  for (const k of store.keys()) if (synced(k) && !m[k]) { m[k] = 1; first = true; }
  if (first) setMeta(m);
  const changed = await Promise.race([pull(), new Promise((r) => setTimeout(() => r([]), 3000))]);
  clearInterval(pullTimer);
  pullTimer = setInterval(() => { if (document.visibilityState === 'visible') pull().then((keys) => keys.length && onChange?.(keys)); }, 60e3);
  if (!listening) {
    listening = true;
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') pull().then((keys) => keys.length && onChange?.(keys)); else if (dirty.size) push(); });
    window.addEventListener('pagehide', () => { if (dirty.size) push(true); });
  }
  return changed;
}

/** Take what the relay holds that is newer; send up what this browser has that is newer. Returns the keys changed. */
async function pull() {
  if (!api) return [];
  let items;
  try {
    items = (await api.get('/prefs')).items || {};
  } catch (err) {
    syncState.error = err.message || String(err);
    return [];
  }
  const m = meta();
  const changed = [];
  applying = true;
  try {
    for (const [k, it] of Object.entries(items)) {
      if (!synced(k) || !it || typeof it.t !== 'number' || it.t <= (m[k] || 0)) continue;
      let v = it.v;
      if (k === 'settings') {
        const mine = store.get('settings', {});
        v = { ...v };
        for (const x of LOCAL_SETTINGS) { if (x in mine) v[x] = mine[x]; else delete v[x]; }
      }
      store.set(k, v);
      m[k] = it.t;
      changed.push(k);
    }
  } finally {
    applying = false;
  }
  setMeta(m);
  // anything here that the relay lacks or holds an older copy of
  for (const k of store.keys()) {
    if (!synced(k)) continue;
    if (!items[k] || (m[k] || 0) > items[k].t) dirty.add(k);
  }
  for (const k of dirty) if (!m[k] || m[k] === 1) { m[k] = Date.now(); }
  setMeta(m);
  syncState.at = Date.now();
  syncState.error = null;
  if (dirty.size) push();
  return changed;
}

async function push(keepalive = false) {
  clearTimeout(pushTimer);
  if (!api || !dirty.size) return;
  const m = meta();
  const items = {};
  for (const k of dirty) items[k] = { v: forRelay(k, store.get(k, null)), t: m[k] || Date.now() };
  const sent = [...dirty];
  dirty.clear();
  try {
    await api.post('/prefs', { items }, keepalive);
    syncState.error = null;
    syncState.at = Date.now();
  } catch (err) {
    for (const k of sent) dirty.add(k); // try again with the next change or pull
    syncState.error = err.message || String(err);
  }
  syncState.pending = dirty.size;
}
