// Chart Desk relay: a Cloudflare Worker between the chart page and EODHD.
//
// It keeps your EODHD key off the page, lets the browser read EODHD's answers
// (EODHD doesn't send the cross-site header browsers need), only passes the
// four read-only calls the app makes, and caches answers briefly to save
// requests from your EODHD daily quota.
//
// Settings (Cloudflare dashboard > the Worker > Settings > Variables and Secrets):
//   EODHD_API_TOKEN  secret  your EODHD API key
//   ACCESS_KEY       secret  a password of your choosing; the page sends it with each request
//   ALLOWED_ORIGINS  text    the page's origin, e.g. https://your-name.github.io (comma-separated for several)

const ROUTES = [/^\/api\/eod\/[^/]+$/, /^\/api\/intraday\/[^/]+$/, /^\/api\/real-time\/[^/]+$/, /^\/api\/search\/[^/]+$/];
const PARAMS = new Set(['from', 'to', 'period', 'interval', 's', 'limit', 'type', 'order', 'exchange']);
const TTL = { eod: 300, intraday: 60, 'real-time': 15, search: 86400 };

function sameKey(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !b) return false;
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
    const originOk = !origin || allowed.length === 0 || allowed.includes(origin);
    const cors = origin && originOk
      ? {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Headers': 'X-Access-Key',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Max-Age': '86400',
          Vary: 'Origin',
        }
      : {};

    if (request.method === 'OPTIONS') return new Response(null, { status: originOk ? 204 : 403, headers: cors });
    if (!originOk) return json({ error: `This relay doesn't accept requests from ${origin}. Add it to ALLOWED_ORIGINS.` }, 403, cors);
    if (request.method !== 'GET') return json({ error: 'Only GET requests are allowed.' }, 405, cors);
    if (!env.EODHD_API_TOKEN || !env.ACCESS_KEY) {
      return json({ error: 'The relay is missing EODHD_API_TOKEN or ACCESS_KEY. Set both in the Worker settings.' }, 500, cors);
    }
    if (!sameKey(request.headers.get('X-Access-Key') || '', env.ACCESS_KEY)) {
      return json({ error: 'Wrong access key.' }, 401, cors);
    }

    const url = new URL(request.url);
    if (!ROUTES.some((r) => r.test(url.pathname))) return json({ error: 'Unknown route.' }, 404, cors);
    const kind = url.pathname.split('/')[2];

    const upstream = new URL('https://eodhd.com' + url.pathname);
    for (const [k, v] of url.searchParams) if (PARAMS.has(k)) upstream.searchParams.set(k, v);
    upstream.searchParams.set('fmt', 'json');

    // The cache key never contains the API token.
    const cacheKey = new Request('https://relay.cache' + upstream.pathname + upstream.search);
    const cache = typeof caches !== 'undefined' ? caches.default : null;
    if (cache) {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const res = new Response(hit.body, hit);
        for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
        return res;
      }
    }

    upstream.searchParams.set('api_token', env.EODHD_API_TOKEN);
    let res;
    try {
      res = await fetch(upstream.toString(), { headers: { Accept: 'application/json' } });
    } catch {
      return json({ error: "The relay couldn't reach EODHD. Try again in a minute." }, 502, cors);
    }
    const body = await res.text();
    if (!res.ok) {
      const reason = res.status === 402 || res.status === 403
        ? 'EODHD refused this request. Your plan may not include this data.'
        : res.status === 429
          ? "You've reached your EODHD request limit for now."
          : `EODHD answered ${res.status}.`;
      return json({ error: reason }, res.status === 404 ? 404 : 502, cors);
    }
    const out = new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${TTL[kind] || 60}` },
    });
    if (cache) ctx?.waitUntil?.(cache.put(cacheKey, out.clone()));
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  },
};
