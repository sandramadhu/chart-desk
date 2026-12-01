// Chart Desk's service worker: keeps the app's own files (the page, styles, scripts, icons and the chart library) so
// it opens from the Home Screen quickly and even offline. Prices, books and everything else from the relay are never
// stored here: those requests go to another address, or are fetch() calls, and pass straight through.
const CACHE = 'chart-desk-shell-v45'; // keep in step with APP_VERSION in js/app.js
const SHELL = ['./', 'index.html', 'styles.css', 'css/mobile.css', 'manifest.webmanifest', 'icons/favicon.svg', 'icons/icon-192.png'];
const LIB = 'https://cdn.jsdelivr.net/npm/lightweight-charts@';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

/** Only the app's files: the page and its styles, scripts, icons and manifest, and the chart library. */
function isShell(req, url) {
  if (req.method !== 'GET') return false;
  if (url.href.startsWith(LIB)) return true;
  if (url.origin !== self.location.origin) return false; // the relay, Finnhub, anything else
  if (url.search.includes('key=')) return false;
  return ['document', 'script', 'style', 'image', 'manifest'].includes(req.destination);
}

// the network first (so a new version shows at once), the kept copy when offline
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (!isShell(e.request, url)) return;
  // cache: 'no-cache' asks the server each time (a quick 304 when nothing changed), never the browser's own
  // 10-minute copy, so a new version shows the next time the app opens
  const fresh = e.request.mode === 'navigate' ? fetch(url.href, { cache: 'no-cache', credentials: 'same-origin' }) : fetch(e.request, { cache: 'no-cache' });
  e.respondWith(
    fresh.then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request).then((hit) => hit || (e.request.mode === 'navigate' ? caches.match('index.html') : Response.error()))),
  );
});
