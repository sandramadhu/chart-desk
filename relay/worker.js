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
//   FINNHUB_API_KEY  secret, optional: Finnhub key for live prices
//   BOOK_GITHUB_TOKEN  secret, optional: read-only GitHub token for the books (ledger and weekly design)
//   BOOK_REPO        text, optional: owner/name of the repository whose `book` branch holds them
//   BOOK_CONFIG      text, optional: its sigrunner config file (default config.github.toml), for strategy names

const ROUTES = [/^\/api\/eod\/[^/]+$/, /^\/api\/intraday\/[^/]+$/, /^\/api\/real-time\/[^/]+$/, /^\/api\/search\/[^/]+$/,
  /^\/api\/calendar\/earnings$/, /^\/api\/fundamentals\/[^/]+$/];
const PARAMS = new Set(['from', 'to', 'period', 'interval', 's', 'limit', 'type', 'order', 'exchange', 'symbols', 'filter']);
const TTL = { eod: 300, intraday: 60, 'real-time': 15, search: 86400, calendar: 21600, fundamentals: 43200 };
const FEEDS = new Set(['us', 'us-quote', 'forex', 'crypto']);
const WS_HOST = 'https://ws.eodhistoricaldata.com';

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
    const url = new URL(request.url);
    // Live prices: a browser can't put headers on a WebSocket, so the access key comes in the address.
    const live = url.pathname === '/live' ? [url.pathname] : null;
    if (live) {
      if (!sameKey(url.searchParams.get('key') || '', env.ACCESS_KEY)) return json({ error: 'Wrong access key.' }, 401, cors);
      return finnhub(request, env);
    }
    const feed = url.pathname.match(/^\/ws\/([a-z-]+)$/);
    if (feed) {
      if (!sameKey(url.searchParams.get('key') || '', env.ACCESS_KEY)) return json({ error: 'Wrong access key.' }, 401, cors);
      return stream(request, env, feed[1]);
    }
    if (!sameKey(request.headers.get('X-Access-Key') || '', env.ACCESS_KEY)) {
      return json({ error: 'Wrong access key.' }, 401, cors);
    }
    if (url.pathname === '/book') return book(env, ctx, cors, url.searchParams.has('fresh'));
    if (url.pathname === '/next') return next(env, ctx, cors, url.searchParams.has('fresh'));
    if (url.pathname === '/earnings') return earnings(env, ctx, cors, url);
    if (url.pathname === '/eps') return epsHistory(env, ctx, cors, url);
    if (url.pathname === '/results') return results(env, ctx, cors, url);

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

/**
 * Pass a live feed through: the page subscribes to symbols, EODHD streams each
 * trade (or bid/ask for currencies) back. Only subscribe and unsubscribe
 * messages go upstream.
 */
async function stream(request, env, feed) {
  if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
    return json({ error: 'This address only accepts WebSocket connections.' }, 426, {});
  }
  if (!FEEDS.has(feed)) return json({ error: 'Unknown feed.' }, 404, {});
  let up;
  try {
    up = await fetch(`${WS_HOST}/ws/${feed}?api_token=${encodeURIComponent(env.EODHD_API_TOKEN)}`, { headers: { Upgrade: 'websocket' } });
  } catch {
    return json({ error: "The relay couldn't reach EODHD's live feed." }, 502, {});
  }
  const upstream = up.webSocket;
  if (!upstream) {
    return json({ error: `EODHD refused the live feed (${up.status}). Your plan may not include it.` }, 502, {});
  }
  upstream.accept();
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  let open = true;
  const closeBoth = (code, reason) => {
    if (!open) return;
    open = false;
    try { server.close(code, reason); } catch { /* already closed */ }
    try { upstream.close(code, reason); } catch { /* already closed */ }
  };
  server.addEventListener('message', (e) => {
    try {
      const m = JSON.parse(e.data);
      if ((m.action === 'subscribe' || m.action === 'unsubscribe') && typeof m.symbols === 'string' && m.symbols.length < 2000) {
        upstream.send(JSON.stringify({ action: m.action, symbols: m.symbols }));
      }
    } catch { /* ignore anything else */ }
  });
  upstream.addEventListener('message', (e) => { try { server.send(e.data); } catch { closeBoth(1011, 'relay error'); } });
  server.addEventListener('close', () => closeBoth(1000, 'page closed'));
  upstream.addEventListener('close', (e) => closeBoth(1000, `EODHD closed the feed${e.reason ? ': ' + e.reason : ''}`.slice(0, 120)));
  server.addEventListener('error', () => closeBoth(1011, 'page error'));
  upstream.addEventListener('error', () => closeBoth(1011, 'EODHD feed error'));
  return new Response(null, { status: 101, webSocket: client });
}

/**
 * Finnhub's live trades. The relay connects with FINNHUB_API_KEY, so the page
 * never sees it; the page only subscribes and unsubscribes symbols.
 * Problems reach the page as Finnhub-style error messages, because a browser
 * can't read the body of a refused WebSocket.
 */
async function finnhub(request, env) {
  if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
    return json({ error: 'This address only accepts WebSocket connections.' }, 426, {});
  }
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  const fail = (msg) => {
    try { server.send(JSON.stringify({ type: 'error', msg })); server.close(1000, msg.slice(0, 120)); } catch { /* closed */ }
    return new Response(null, { status: 101, webSocket: client });
  };
  if (!env.FINNHUB_API_KEY) return fail('relay-no-key');
  let up;
  try {
    up = await fetch(`https://ws.finnhub.io/?token=${encodeURIComponent(env.FINNHUB_API_KEY)}`, { headers: { Upgrade: 'websocket' } });
  } catch {
    return fail("The relay couldn't reach Finnhub.");
  }
  const upstream = up.webSocket;
  if (!upstream) return fail(up.status === 401 || up.status === 403 ? 'finnhub-refused' : `Finnhub refused the connection (${up.status}).`);
  upstream.accept();
  let open = true;
  const closeBoth = (code, reason) => {
    if (!open) return;
    open = false;
    try { server.close(code, reason); } catch { /* closed */ }
    try { upstream.close(code, reason); } catch { /* closed */ }
  };
  server.addEventListener('message', (e) => {
    try {
      const m = JSON.parse(e.data);
      if ((m.type === 'subscribe' || m.type === 'unsubscribe') && typeof m.symbol === 'string' && /^[A-Za-z0-9:._\-^/]{1,40}$/.test(m.symbol)) {
        upstream.send(JSON.stringify({ type: m.type, symbol: m.symbol }));
      }
    } catch { /* ignore anything else */ }
  });
  upstream.addEventListener('message', (e) => { try { server.send(e.data); } catch { closeBoth(1011, 'relay error'); } });
  server.addEventListener('close', () => closeBoth(1000, 'page closed'));
  upstream.addEventListener('close', (e) => closeBoth(1000, `Finnhub closed the feed${e.reason ? ': ' + e.reason : ''}`.slice(0, 120)));
  server.addEventListener('error', () => closeBoth(1011, 'page error'));
  upstream.addEventListener('error', () => closeBoth(1011, 'Finnhub feed error'));
  return new Response(null, { status: 101, webSocket: client });
}

/**
 * Your books: each ledger file and the weekly design's entries, read from the
 * `book` branch with a read-only token and cached for five minutes (?fresh skips the cache).
 */
async function book(env, ctx, cors, fresh = false) {
  if (!env.BOOK_GITHUB_TOKEN || !env.BOOK_REPO) return json({ error: 'book-not-configured' }, 404, cors);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request('https://relay.cache/book');
  if (cache && !fresh) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const res = new Response(hit.body, hit);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    }
  }
  const branch = env.BOOK_BRANCH || 'book';
  const gh = (path) => fetch(`https://api.github.com/repos/${env.BOOK_REPO}/contents/${path}?ref=${encodeURIComponent(branch)}`, {
    headers: {
      Authorization: `Bearer ${env.BOOK_GITHUB_TOKEN}`, Accept: 'application/vnd.github.raw+json',
      'User-Agent': 'chart-desk-relay', 'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  let dir;
  try { dir = await gh('ledger'); } catch { return json({ error: "The relay couldn't reach GitHub." }, 502, cors); }
  if (!dir.ok) {
    const why = [401, 403, 404].includes(dir.status)
      ? "GitHub refused the book token, or the token can't see the repository's book branch."
      : `GitHub answered ${dir.status}.`;
    return json({ error: why }, 502, cors);
  }
  const files = (await dir.json()).filter((f) => f.type === 'file' && f.name.endsWith('.json')).slice(0, 5);
  const ledgers = {};
  for (const f of files) {
    const r = await gh(`ledger/${f.name}`);
    if (r.ok) ledgers[f.name.replace(/\.json$/, '')] = await r.json();
  }
  const d = await gh('weekly/design.json');
  const design = d.ok ? await d.json() : null;
  const m = await gh('monthly/design.json');
  const monthlyDesign = m.ok ? await m.json() : null;
  // The strategies sigrunner is configured to follow, from its config on the default branch.
  let config = null;
  const c = await fetch(`https://api.github.com/repos/${env.BOOK_REPO}/contents/${env.BOOK_CONFIG || 'config.github.toml'}`, {
    headers: {
      Authorization: `Bearer ${env.BOOK_GITHUB_TOKEN}`, Accept: 'application/vnd.github.raw+json',
      'User-Agent': 'chart-desk-relay', 'X-GitHub-Api-Version': '2022-11-28',
    },
  }).catch(() => null);
  if (c?.ok) config = strategies(await c.text());
  const out = new Response(JSON.stringify({ ledgers, design, monthlyDesign, config, at: new Date().toISOString() }), {
    status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=300' },
  });
  if (cache) ctx?.waitUntil?.(cache.put(cacheKey, new Response(out.clone().body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } })));
  for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
  return out;
}

/** From sigrunner's TOML config, only each section's design settings (nothing else leaves the relay). */
function strategies(toml) {
  const out = {};
  let section = null;
  for (const raw of toml.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    const h = line.match(/^\[([A-Za-z0-9_.-]+)\]$/);
    if (h) { section = h[1]; continue; }
    const kv = line.match(/^(design|design_sleeve|design_from)\s*=\s*"([^"]*)"$/);
    if (kv && (section === 'weekly' || section === 'monthly')) (out[section] ||= {})[kv[1]] = kv[2];
  }
  return out;
}

/** GitHub's contents API for the book repository: a file's text, or a directory's listing. */
function github(env, path, ref) {
  const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  return fetch(`https://api.github.com/repos/${env.BOOK_REPO}/contents/${path}${q}`, {
    headers: {
      Authorization: `Bearer ${env.BOOK_GITHUB_TOKEN}`, Accept: 'application/vnd.github.raw+json',
      'User-Agent': 'chart-desk-relay', 'X-GitHub-Api-Version': '2022-11-28',
    },
  });
}

/**
 * What's coming next: the two latest weekly signal reports' explanations (the engine's ranking), the latest weekly
 * decision (the design's rank limit and pending takeovers), the sectors, and the two latest screener files. The big
 * files pass through as text, unparsed, to keep the relay's work small. Cached for 30 minutes (?fresh skips it).
 */
async function next(env, ctx, cors, fresh = false) {
  if (!env.BOOK_GITHUB_TOKEN || !env.BOOK_REPO) return json({ error: 'book-not-configured' }, 404, cors);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request('https://relay.cache/next');
  if (cache && !fresh) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const res = new Response(hit.body, hit);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    }
  }
  const branch = env.BOOK_BRANCH || 'book';
  const list = async (dir) => {
    const r = await github(env, dir, branch);
    return r.ok ? (await r.json()).filter((f) => f.type === 'file').map((f) => f.name).sort() : [];
  };
  const text = async (path) => {
    const r = await github(env, path, branch);
    return r.ok ? r.text() : null;
  };
  let reports;
  try {
    reports = await list('reports');
  } catch {
    return json({ error: "The relay couldn't reach GitHub." }, 502, cors);
  }
  // report_weekly_<signal>_<made>.explain.json: the last one made for each of the two latest signals
  const bySignal = new Map();
  for (const f of reports) {
    const m = f.match(/^report_weekly_(\d{4}-\d{2}-\d{2})_.*\.explain\.json$/);
    if (m) bySignal.set(m[1], f);
  }
  const signals = [...bySignal.keys()].sort();
  const latestSignal = signals[signals.length - 1] || null;
  const prevSignal = signals[signals.length - 2] || null;
  const [latest, prev, sectors, decisions, screens] = await Promise.all([
    latestSignal ? text(`reports/${bySignal.get(latestSignal)}`) : null,
    prevSignal ? text(`reports/${bySignal.get(prevSignal)}`) : null,
    text('sectors.json'),
    list('weekly/decisions'),
    list('screener'),
  ]);
  const decision = decisions.length ? await text(`weekly/decisions/${decisions[decisions.length - 1]}`) : null;
  const mds = screens.filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f));
  const [screener, screenerPrev] = await Promise.all([
    mds.length ? text(`screener/${mds[mds.length - 1]}`) : null,
    mds.length > 1 ? text(`screener/${mds[mds.length - 2]}`) : null,
  ]);
  const raw = (t) => (t && /^\s*[{[]/.test(t) ? t : 'null');
  const body = `{"signal":${JSON.stringify(latestSignal)},"prevSignal":${JSON.stringify(prevSignal)},`
    + `"latest":${raw(latest)},"prev":${raw(prev)},"sectors":${raw(sectors)},"decision":${raw(decision)},`
    + `"screenerDate":${JSON.stringify(mds.length ? mds[mds.length - 1].slice(0, 10) : null)},`
    + `"screener":${JSON.stringify(screener)},"screenerPrev":${JSON.stringify(screenerPrev)},"at":${JSON.stringify(new Date().toISOString())}}`;
  const out = new Response(body, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=1800' } });
  if (cache) ctx?.waitUntil?.(cache.put(cacheKey, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=1800' } })));
  for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
  return out;
}

/**
 * A stock's upcoming earnings dates, from Finnhub's earnings calendar (EODHD's needs a plan that includes it):
 * /earnings?symbol=AAPL&from=YYYY-MM-DD&to=YYYY-MM-DD. Cached for 12 hours.
 */
async function earnings(env, ctx, cors, url) {
  if (!env.FINNHUB_API_KEY) return json({ error: 'The relay has no Finnhub key for earnings dates.' }, 404, cors);
  const symbol = url.searchParams.get('symbol') || '';
  const from = url.searchParams.get('from') || '';
  const to = url.searchParams.get('to') || '';
  // no symbol: every company's dates in the range, in one call (the page's upcoming dates use this)
  if ((symbol && !/^[A-Z0-9.\-]{1,12}$/.test(symbol)) || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return json({ error: 'Give symbol, from and to.' }, 400, cors);
  }
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(`https://relay.cache/earnings/${symbol || 'ALL'}/${from}/${to}`);
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const res = new Response(hit.body, hit);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    }
  }
  let r;
  try {
    r = await fetch(`https://finnhub.io/api/v1/calendar/earnings?${symbol ? `symbol=${encodeURIComponent(symbol)}&` : ''}from=${from}&to=${to}&token=${encodeURIComponent(env.FINNHUB_API_KEY)}`);
  } catch {
    return json({ error: "The relay couldn't reach Finnhub." }, 502, cors);
  }
  if (!r.ok) {
    return json({ error: r.status === 429 ? "You've reached Finnhub's request limit for now." : r.status === 401 || r.status === 403 ? "Finnhub refused this request. Your plan may not include it." : `Finnhub answered ${r.status}.` }, 502, cors);
  }
  const body = await r.text();
  const out = new Response(body, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=43200' } });
  if (cache) ctx?.waitUntil?.(cache.put(cacheKey, out.clone()));
  for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
  return out;
}

/** A stock's reported quarters (EPS actual, estimate, surprise, period) from Finnhub: /eps?symbol=AAPL. Cached 12 hours. */
async function epsHistory(env, ctx, cors, url) {
  if (!env.FINNHUB_API_KEY) return json({ error: 'The relay has no Finnhub key for earnings.' }, 404, cors);
  const symbol = url.searchParams.get('symbol') || '';
  if (!/^[A-Z0-9.\-]{1,12}$/.test(symbol)) return json({ error: 'Give a symbol.' }, 400, cors);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(`https://relay.cache/eps/${symbol}`);
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const res = new Response(hit.body, hit);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    }
  }
  let r;
  try {
    r = await fetch(`https://finnhub.io/api/v1/stock/earnings?symbol=${encodeURIComponent(symbol)}&limit=12&token=${encodeURIComponent(env.FINNHUB_API_KEY)}`);
  } catch {
    return json({ error: "The relay couldn't reach Finnhub." }, 502, cors);
  }
  if (!r.ok) {
    return json({ error: r.status === 429 ? "You've reached Finnhub's request limit for now." : r.status === 401 || r.status === 403 ? 'Finnhub refused this request. Your plan may not include it.' : `Finnhub answered ${r.status}.` }, 502, cors);
  }
  const body = await r.text();
  const out = new Response(body, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=43200' } });
  if (cache) ctx?.waitUntil?.(cache.put(cacheKey, out.clone()));
  for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
  return out;
}

const SEC_UA = 'Chart Desk personal charting tool';
const REVENUE_TAGS = ['RevenueFromContractWithCustomerExcludingAssessedTax', 'Revenues', 'SalesRevenueNet',
  'RevenueFromContractWithCustomerIncludingAssessedTax'];

/**
 * A company's reported quarters from SEC EDGAR (official and free): its earnings-release filings (8-K item 2.02,
 * with their exact time) and its diluted EPS and revenue facts. The SEC company number comes from Finnhub's filings
 * list. The filings and facts pass through as text for the page to read. /results?symbol=AAPL, cached 12 hours.
 */
async function results(env, ctx, cors, url) {
  const symbol = (url.searchParams.get('symbol') || '').toUpperCase();
  if (!/^[A-Z0-9.\-]{1,12}$/.test(symbol)) return json({ error: 'Give a symbol.' }, 400, cors);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(`https://relay.cache/results/${symbol}`);
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const res = new Response(hit.body, hit);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    }
  }
  if (!env.FINNHUB_API_KEY) return json({ error: 'The relay needs the Finnhub key to find the company at the SEC.' }, 404, cors);
  let cik = null;
  const cikKey = new Request(`https://relay.cache/cik/${symbol}`);
  const known = cache ? await cache.match(cikKey) : null;
  if (known) cik = (await known.text()) || null;
  if (!cik) {
    try {
      const f = await fetch(`https://finnhub.io/api/v1/stock/filings?symbol=${encodeURIComponent(symbol)}&token=${encodeURIComponent(env.FINNHUB_API_KEY)}`);
      if (f.ok) {
        const text = await f.text();
        const m = text.match(/"cik"\s*:\s*"?(\d+)/);
        if (m) cik = m[1].padStart(10, '0');
      } else if (f.status === 401 || f.status === 403) {
        return json({ error: "Finnhub's plan doesn't include company filings." }, 502, cors);
      }
    } catch { /* below */ }
    if (cik && cache) ctx?.waitUntil?.(cache.put(cikKey, new Response(cik, { headers: { 'Cache-Control': 'public, max-age=2592000' } })));
  }
  if (!cik) return json({ error: `No SEC filer found for ${symbol} (funds and foreign listings have no quarterly results here).` }, 404, cors);
  const sec = (path) => fetch(`https://data.sec.gov/${path}`, { headers: { 'User-Agent': SEC_UA, Accept: 'application/json' } })
    .then((r) => (r.ok ? r.text() : null)).catch(() => null);
  const [submissions, eps, ...revs] = await Promise.all([
    sec(`submissions/CIK${cik}.json`),
    sec(`api/xbrl/companyconcept/CIK${cik}/us-gaap/EarningsPerShareDiluted.json`),
    ...REVENUE_TAGS.map((t) => sec(`api/xbrl/companyconcept/CIK${cik}/us-gaap/${t}.json`)),
  ]);
  if (!submissions) return json({ error: "The SEC didn't answer. Try again in a minute." }, 502, cors);
  const raw = (t) => (t && /^\s*{/.test(t) ? t : 'null');
  const body = `{"symbol":${JSON.stringify(symbol)},"cik":${JSON.stringify(cik)},"submissions":${raw(submissions)},`
    + `"eps":${raw(eps)},"revenue":[${revs.map(raw).join(',')}]}`;
  const out = new Response(body, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=43200' } });
  if (cache) ctx?.waitUntil?.(cache.put(cacheKey, out.clone()));
  for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
  return out;
}
