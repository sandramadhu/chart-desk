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
//   LIVE_HUB         Durable Object binding (wrangler.toml): the one shared Finnhub connection
//   PREFS            Durable Object binding (wrangler.toml): your settings, watchlists and drawings, for every device
//   USAGE            Durable Object binding (wrangler.toml): the meter of EODHD calls, by day, hour, device and reason
//   ALPACA_KEY_ID, ALPACA_SECRET_KEY  secrets, optional: Alpaca's free market data, for the 15-minute chart
//   SEC_CONTACT     secret, optional: the email the SEC asks of automated readers of its filing archive; with it the
//                   market cap adds up every share class from the latest 10-Q or 10-K's cover page

const ROUTES = [/^\/api\/eod\/[^/]+$/, /^\/api\/intraday\/[^/]+$/, /^\/api\/real-time\/[^/]+$/, /^\/api\/search\/[^/]+$/,
  /^\/api\/calendar\/earnings$/, /^\/api\/fundamentals\/[^/]+$/];
const PARAMS = new Set(['from', 'to', 'period', 'interval', 's', 'limit', 'type', 'order', 'exchange', 'symbols', 'filter']);
const TTL = { eod: 300, intraday: 60, 'real-time': 15, search: 86400, calendar: 21600, fundamentals: 43200 };
/**
 * Daily history changes once a day, when EODHD adds the session after the close: kept until 6:30 pm New York time
 * (when the day's row is in), at most 12 hours and at least 5 minutes. The day's own price comes from the quotes.
 */
function eodTtl(now = Date.now()) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
  const mins = Number(p.find((x) => x.type === 'hour').value) * 60 + Number(p.find((x) => x.type === 'minute').value);
  const until = mins < 1110 ? 1110 - mins : 1440 - mins + 1110; // to the next 18:30
  return Math.max(300, Math.min(43200, until * 60));
}
/** What each request costs in EODHD calls (its docs: 1 a ticker for prices, 5 for intraday, 10 for fundamentals). */
const COST = { eod: 1, intraday: 5, search: 1, calendar: 1, fundamentals: 10 };
/** One ticker's delayed quote is kept this long and serves every device (the page asks each minute at most). */
const QUOTE_TTL = 45;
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
          'Access-Control-Allow-Headers': 'X-Access-Key, Content-Type',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Max-Age': '86400',
          Vary: 'Origin',
        }
      : {};

    if (request.method === 'OPTIONS') return new Response(null, { status: originOk ? 204 : 403, headers: cors });
    if (!originOk) return json({ error: `This relay doesn't accept requests from ${origin}. Add it to ALLOWED_ORIGINS.` }, 403, cors);
    const isPrefs = new URL(request.url).pathname === '/prefs';
    if (request.method !== 'GET' && !(isPrefs && request.method === 'POST')) return json({ error: 'Only GET requests are allowed.' }, 405, cors);
    if (!env.EODHD_API_TOKEN || !env.ACCESS_KEY) {
      return json({ error: 'The relay is missing EODHD_API_TOKEN or ACCESS_KEY. Set both in the Worker settings.' }, 500, cors);
    }
    const url = new URL(request.url);
    // Live prices: a browser can't put headers on a WebSocket, so the access key comes in the address.
    const live = url.pathname === '/live' ? [url.pathname] : null;
    if (live) {
      if (!sameKey(url.searchParams.get('key') || '', env.ACCESS_KEY)) return json({ error: 'Wrong access key.' }, 401, cors);
      // one shared Finnhub connection for every tab and device (Finnhub allows one per key); the plain proxy where
      // the Durable Object isn't bound (the local dev server)
      if (env.LIVE_HUB) return env.LIVE_HUB.get(env.LIVE_HUB.idFromName('finnhub')).fetch(request);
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
    // who asked and why, for the usage meter (the page adds _c and _why; neither goes to EODHD)
    const tag = { c: clean(url.searchParams.get('_c')) || 'other', why: clean(url.searchParams.get('_why')) || '' };
    const outer = ctx;
    ctx = { waitUntil: (p) => (outer?.waitUntil ? outer.waitUntil(p) : p), tag, env };
    if (url.pathname === '/usage') return usage(env, ctx, cors, request);
    if (url.pathname === '/bars') return alpacaBars(env, ctx, cors, url);
    if (url.pathname === '/news') return alpacaNews(env, ctx, cors, url);
    if (url.pathname === '/snap') return alpacaSnap(env, ctx, cors, url);
    if (url.pathname === '/late') return alpacaLate(env, ctx, cors, url);
    if (url.pathname === '/book') return book(env, ctx, cors, url.searchParams.has('fresh'));
    if (url.pathname === '/next') return next(env, ctx, cors, url.searchParams.has('fresh'));
    if (url.pathname === '/earnings') return earnings(env, ctx, cors, url);
    if (url.pathname === '/datenews') return dateNews(env, ctx, cors, url);
    if (url.pathname === '/eps') return epsHistory(env, ctx, cors, url);
    if (url.pathname === '/results') return results(env, ctx, cors, url);
    if (url.pathname === '/index') return indexMembers(env, ctx, cors, url);
    if (url.pathname === '/rs') return rsScores(env, ctx, cors, url);
    if (isPrefs) return prefs(request, env, cors);
    if (url.pathname === '/ext') return extQuotes(env, ctx, cors, url);

    if (!ROUTES.some((r) => r.test(url.pathname))) return json({ error: 'Unknown route.' }, 404, cors);
    const kind = url.pathname.split('/')[2];
    if (kind === 'real-time') return realTime(env, ctx, cors, url);
    if (bondOf(decodeURIComponent(url.pathname.split('/')[3] || ''))) {
      if (kind === 'eod') return bondEod(ctx, cors, url, decodeURIComponent(url.pathname.split('/')[3]));
      return json({ error: 'Treasury yields have prices and daily history only.' }, 404, cors);
    }

    const upstream = new URL('https://eodhd.com' + url.pathname);
    for (const [k, v] of url.searchParams) if (PARAMS.has(k)) upstream.searchParams.set(k, v);
    upstream.searchParams.set('fmt', 'json');

    // The cache key never contains the API token.
    const cacheKey = new Request('https://relay.cache' + upstream.pathname + upstream.search);
    const cache = typeof caches !== 'undefined' ? caches.default : null;
    const weight = COST[kind] ?? 1;
    if (cache) {
      const hit = await cache.match(cacheKey);
      if (hit) {
        meter(ctx, kind, weight, true);
        const res = new Response(hit.body, hit);
        for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
        return res;
      }
    }

    upstream.searchParams.set('api_token', env.EODHD_API_TOKEN);
    let res;
    meter(ctx, kind, weight, false);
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
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${kind === 'eod' ? eodTtl() : TTL[kind] || 60}` },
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
  // the days around now change most (dates confirmed or moved, results coming in): 30 minutes; further out, 12 hours
  const near = Date.parse(from + 'T00:00:00Z') >= Date.now() - 3 * 86400e3 && Date.parse(to + 'T00:00:00Z') <= Date.now() + 5 * 86400e3;
  const out = new Response(body, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${near ? 1800 : 43200}` } });
  if (cache) ctx?.waitUntil?.(cache.put(cacheKey, out.clone()));
  for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
  return out;
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
/**
 * A company's own announcement of its next results date, from its news (Finnhub's free company news, the last 60
 * days): headlines such as "Okta to Announce Third Quarter Results" whose text names the day ("on Tuesday, December 1,
 * 2026, after market close"). /datenews?symbol=OKTA -> { date, when, headline, source, url, at } or {} when none
 * was found. Cached 6 hours.
 */
async function dateNews(env, ctx, cors, url) {
  if (!env.FINNHUB_API_KEY) return json({ error: 'The relay has no Finnhub key for news.' }, 404, cors);
  const symbol = (url.searchParams.get('symbol') || '').toUpperCase();
  if (!/^[A-Z0-9.\-]{1,12}$/.test(symbol)) return json({ error: 'Give a symbol.' }, 400, cors);
  const cache = typeof caches !== 'undefined' ? caches.default : memCache;
  const cacheKey = new Request(`https://relay.cache/datenews3/${symbol}`);
  const hit = await cache.match(cacheKey);
  if (hit) { const res = new Response(hit.body, hit); for (const [k, v] of Object.entries(cors)) res.headers.set(k, v); return res; }
  const day = (k) => new Date(Date.now() + k * 86400e3).toISOString().slice(0, 10);
  let items;
  try {
    const r = await fetch(`https://finnhub.io/api/v1/company-news?symbol=${encodeURIComponent(symbol)}&from=${day(-60)}&to=${day(0)}&token=${encodeURIComponent(env.FINNHUB_API_KEY)}`);
    if (!r.ok) return json({ error: r.status === 429 ? "You've reached Finnhub's request limit for now." : `Finnhub answered ${r.status}.` }, 502, cors);
    items = await r.json();
  } catch {
    return json({ error: "The relay couldn't reach Finnhub." }, 502, cors);
  }
  const found = pickDateNews(Array.isArray(items) ? items : []);
  const out = new Response(JSON.stringify(found || {}), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=21600' } });
  ctx?.waitUntil?.(cache.put(cacheKey, out.clone()));
  for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
  return out;
}
/** The newest item that announces a results date, and the date it names (on or after the day it was published). */
export function pickDateNews(items) {
  // the company's own notice of the date: "to Announce ... Results", "Sets ... Earnings Release Date", "... Earnings
  // and Conference Call"; not stories about the stock, previews or call transcripts
  const about = /\b(to|will) (announce|report|release|host|present)\b.{0,100}\b(results|earnings|conference call)\b|\b(sets?|schedules?|confirms?)\b.{0,100}\b(results|earnings|conference call)\b|\b(results|earnings)\b.{0,60}\b(release date|date|conference call|webcast)\b/i;
  const not = /transcript|should you|ahead of|preview|what to expect|\bstock\b|\bshares\b|price target|analysts?\b|\bvs\.?\b|\bbeats?\b|\bmiss(es)?\b/i;
  const dateRe = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.? (\d{1,2})(?:st|nd|rd|th)?,?(?: (\d{4}))?/gi;
  const sorted = items.filter((x) => x && x.headline).sort((a, b) => (b.datetime || 0) - (a.datetime || 0));
  for (const x of sorted) {
    if (!about.test(x.headline) || not.test(x.headline)) continue;
    const text = `${x.headline}. ${x.summary || ''}`;
    const pub = new Date((x.datetime || 0) * 1000);
    for (const m of text.matchAll(dateRe)) {
      const mon = MONTHS.findIndex((n) => n.startsWith(m[1].toLowerCase().slice(0, 3)));
      const d = Number(m[2]);
      if (mon < 0 || !(d >= 1 && d <= 31)) continue;
      let y = m[3] ? Number(m[3]) : pub.getUTCFullYear();
      let t = Date.UTC(y, mon, d);
      if (!m[3] && t < pub.getTime() - 86400e3) t = Date.UTC(++y, mon, d); // "January 28" from a December story
      // a results date is after the story and within about 10 weeks of it
      if (t < pub.getTime() + 12 * 3600e3 || t > pub.getTime() + 75 * 86400e3) continue; // ahead of the story
      const tail = text.slice(Math.max(0, m.index - 80), m.index + 160); // "after the market close on Tuesday, December 1"
      const when = /before (the )?(u\.s\. )?((stock )?market|trading)s? (open|opens|session)|before the open|pre-market|premarket|before market hours/i.test(tail) ? 'bmo'
        : /after (the )?(u\.s\. )?((stock )?market|trading)s? (close|closes|session)|after the close|after the bell|post-market|after market hours/i.test(tail) ? 'amc' : '';
      // the date in the headline itself is the company's word; one from the story's text, less sure
      const inHeadline = m.index < x.headline.length;
      return { date: new Date(t).toISOString().slice(0, 10), when, inHeadline, headline: String(x.headline).slice(0, 200), source: x.source || '', url: x.url || '', at: x.datetime || 0 };
    }
  }
  return null;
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
 * list. The filings and facts pass through as text for the page to read. /results?symbol=AAPL, cached 3 hours.
 */
async function results(env, ctx, cors, url) {
  const symbol = (url.searchParams.get('symbol') || '').toUpperCase();
  if (!/^[A-Z0-9.\-]{1,12}$/.test(symbol)) return json({ error: 'Give a symbol.' }, 400, cors);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(`https://relay.cache/results6/${symbol}`);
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
  // the shares outstanding (the filing's cover page; a company with share classes has none there, so the average
  // basic shares of its latest quarter stand in) make the market cap
  // two requests: the filings list, and the company's facts in one file (1-5 MB), from which only the few figures
  // used are cut out as text (parsing all of it would cost the relay's CPU)
  const [submissions, facts] = await Promise.all([
    sec(`submissions/CIK${cik}.json`),
    sec(`api/xbrl/companyfacts/CIK${cik}.json`),
  ]);
  if (!submissions) return json({ error: "The SEC didn't answer. Try again in a minute." }, 502, cors);
  const eps = factText(facts, 'EarningsPerShareDiluted');
  const shares = factText(facts, 'EntityCommonStockSharesOutstanding');
  const sharesBasic = factText(facts, 'WeightedAverageNumberOfSharesOutstandingBasic');
  const revs = REVENUE_TAGS.map((t) => factText(facts, t));
  const raw = (t) => (t && /^\s*{/.test(t) ? t : 'null');
  const cover = await coverShares(env, cik, submissions);
  const body = `{"symbol":${JSON.stringify(symbol)},"cik":${JSON.stringify(cik)},"submissions":${raw(submissions)},`
    + `"eps":${raw(eps)},"shares":${raw(shares)},"sharesBasic":${raw(sharesBasic)},"cover":${JSON.stringify(cover)},`
    + `"revenue":[${revs.map(raw).join(',')}]}`;
  const out = new Response(body, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=10800' } });
  if (cache) ctx?.waitUntil?.(cache.put(cacheKey, out.clone()));
  for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
  return out;
}

/** One concept's object ({ label, description, units }) cut from the company-facts text, or null. */
export function factText(text, tag) {
  if (!text) return null;
  const key = `"${tag}":{`;
  const at = text.indexOf(key);
  if (at < 0) return null;
  const start = at + key.length - 1;
  let depth = 0;
  let inStr = false;
  for (let i = start; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (inStr) {
      if (ch === 92) i++; // a backslash: skip what it escapes
      else if (ch === 34) inStr = false;
    } else if (ch === 34) inStr = true;
    else if (ch === 123) depth++;
    else if (ch === 125 && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/**
 * Every share class outstanding, from the cover page of the latest 10-Q or 10-K (its R1 page in the SEC's archive):
 * SNAP's or GOOGL's classes A, B and C are only there. The archive asks automated readers for a contact email:
 * without SEC_CONTACT this is skipped (the page then uses the average basic shares). { n, date, form } or null.
 */
async function coverShares(env, cik, submissionsText) {
  if (!env.SEC_CONTACT) return null;
  try {
    const r = JSON.parse(submissionsText).filings?.recent;
    const i = (r?.form || []).findIndex((f) => f === '10-Q' || f === '10-K');
    if (i < 0) return null;
    const accn = r.accessionNumber[i].replace(/-/g, '');
    const res = await fetch(`https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accn}/R1.htm`,
      { headers: { 'User-Agent': `Chart Desk ${env.SEC_CONTACT}` } });
    if (!res.ok) return null;
    const html = await res.text();
    if (!/Cover|Document and Entity/i.test(html.slice(0, 4000))) return null;
    // the page's header gives the unit: "shares in Thousands" or "in Millions"
    const unit = html.match(/shares in (Thousands|Millions|Billions)/i)?.[1]?.toLowerCase();
    const scale = unit === 'thousands' ? 1e3 : unit === 'millions' ? 1e6 : unit === 'billions' ? 1e9 : 1;
    let n = 0;
    for (const row of html.split(/<tr/i).slice(1)) {
      if (!/Entity Common Stock,? Shares Outstanding/i.test(row)) continue;
      const v = row.match(/class="nump"[^>]*>\s*([\d,]+)/i);
      if (v) n += Number(v[1].replace(/,/g, '')) * scale;
    }
    const date = (html.match(/(\w{3}\. \d{1,2}, \d{4})/g) || []).pop() || r.reportDate[i];
    return n > 0 ? { n, date: r.filingDate[i], asOf: date, form: r.form[i] } : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- one shared Finnhub connection
/**
 * Finnhub's free plan allows one live connection per key: a second one (another tab, your phone) knocks the first
 * off. This Durable Object holds the one connection and shares it: each page sends its symbols, Finnhub is asked for
 * all of them (at most 50, the plan's limit; each page's first symbols first), and each page gets only its own
 * trades. When the last page closes, the connection to Finnhub closes a minute later.
 */
const HUB_MAX = 50;
export class LiveHub {
  constructor(state, env) {
    this.env = env;
    this.clients = new Map(); // server socket -> { symbols: string[] }
    this.up = null;
    this.upSymbols = new Set();
    this.retry = 0;
    this.retryTimer = null;
    this.idleTimer = null;
    this.connecting = null;
    this.fatal = null;
  }
  async fetch(request) {
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return json({ error: 'This address only accepts WebSocket connections.' }, 426, {});
    }
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    if (!this.env.FINNHUB_API_KEY) {
      try { server.send(JSON.stringify({ type: 'error', msg: 'relay-no-key' })); server.close(1000, 'relay-no-key'); } catch { /* closed */ }
      return new Response(null, { status: 101, webSocket: client });
    }
    this.clients.set(server, { symbols: [] });
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    server.addEventListener('message', (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      const c = this.clients.get(server);
      if (!c) return;
      const ok = (s) => typeof s === 'string' && /^[A-Za-z0-9:._\-^/]{1,40}$/.test(s);
      if (m.type === 'set' && Array.isArray(m.symbols)) c.symbols = m.symbols.filter(ok).slice(0, HUB_MAX);
      else if (m.type === 'subscribe' && ok(m.symbol) && !c.symbols.includes(m.symbol)) c.symbols.push(m.symbol);
      else if (m.type === 'unsubscribe') c.symbols = c.symbols.filter((s) => s !== m.symbol);
      else return;
      this.sync();
    });
    const gone = () => {
      if (!this.clients.delete(server)) return;
      this.sync();
      if (!this.clients.size && !this.idleTimer) {
        this.idleTimer = setTimeout(() => { this.idleTimer = null; if (!this.clients.size) this.closeUp(); }, 60e3);
      }
    };
    server.addEventListener('close', gone);
    server.addEventListener('error', gone);
    if (this.fatal) this.tell({ type: 'error', msg: this.fatal }, server);
    else this.open();
    return new Response(null, { status: 101, webSocket: client });
  }
  tell(m, only = null) {
    const text = JSON.stringify(m);
    for (const ws of only ? [only] : this.clients.keys()) { try { ws.send(text); } catch { /* closed */ } }
  }
  wanted() {
    // each page's symbols in its own order, taken in turn, so every page gets its first ones
    const lists = [...this.clients.values()].map((c) => c.symbols);
    const out = new Set();
    for (let k = 0; out.size < HUB_MAX && lists.some((l) => k < l.length); k++) {
      for (const l of lists) if (k < l.length && out.size < HUB_MAX) out.add(l[k]);
    }
    return out;
  }
  sync() {
    const up = this.up;
    if (!up) return;
    const want = this.wanted();
    try {
      for (const s of this.upSymbols) if (!want.has(s)) up.send(JSON.stringify({ type: 'unsubscribe', symbol: s }));
      for (const s of want) if (!this.upSymbols.has(s)) up.send(JSON.stringify({ type: 'subscribe', symbol: s }));
      this.upSymbols = want;
    } catch { /* reconnect follows the close */ }
  }
  async open() {
    if (this.up || this.connecting || this.retryTimer || !this.clients.size) return;
    this.connecting = (async () => {
      let res;
      try {
        res = await fetch(`https://ws.finnhub.io/?token=${encodeURIComponent(this.env.FINNHUB_API_KEY)}`, { headers: { Upgrade: 'websocket' } });
      } catch { res = null; }
      const ws = res?.webSocket;
      if (!ws) {
        if (res && (res.status === 401 || res.status === 403)) {
          this.fatal = 'finnhub-refused';
          this.tell({ type: 'error', msg: this.fatal });
          return;
        }
        this.tell({ type: 'status', status: 'reconnecting', msg: res ? `Finnhub answered ${res.status}` : "couldn't reach Finnhub" });
        this.later();
        return;
      }
      ws.accept();
      this.up = ws;
      this.upSymbols = new Set();
      const since = Date.now();
      this.tell({ type: 'status', status: 'live' });
      ws.addEventListener('message', (e) => this.relay(e.data));
      const closed = () => {
        if (this.up !== ws) return;
        this.up = null;
        this.upSymbols = new Set();
        if (Date.now() - since > 30e3) this.retry = 0; // only a connection that held counts as healthy
        if (this.clients.size) {
          this.tell({ type: 'status', status: 'reconnecting', msg: 'Finnhub closed the feed' });
          this.later();
        }
      };
      ws.addEventListener('close', closed);
      ws.addEventListener('error', closed);
      this.sync();
    })().finally(() => { this.connecting = null; });
  }
  later() {
    const delay = Math.min(60e3, 2000 * 2 ** this.retry);
    this.retry = Math.min(this.retry + 1, 5);
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.open(); }, delay);
  }
  closeUp() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const ws = this.up;
    this.up = null;
    this.upSymbols = new Set();
    try { ws?.close(1000, 'no pages open'); } catch { /* closed */ }
  }
  relay(data) {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m.type === 'ping') return;
    if (m.type === 'trade' && Array.isArray(m.data)) {
      for (const [ws, c] of this.clients) {
        if (!c.symbols.length) continue;
        const mine = m.data.filter((t) => c.symbols.includes(t.s));
        if (mine.length) { try { ws.send(JSON.stringify({ type: 'trade', data: mine })); } catch { /* closed */ } }
      }
      return;
    }
    if (m.type === 'error') this.tell({ type: 'status', status: 'note', msg: String(m.msg || '') });
  }
}

// ---------------------------------------------------------------- index members (S&P 500, S&P 400)
const INDEXES = {
  sp500: { title: 'List_of_S%26P_500_companies', min: 480 },
  sp400: { title: 'List_of_S%26P_400_companies', min: 380 },
};
/** {ticker: [name, GICS sector]} from a Wikipedia list's "constituents" table (as sigrunner's sectors.py reads it). */
export function parseMembers(text) {
  const i = text.indexOf('id="constituents"');
  if (i < 0) return {};
  let tab = text.slice(i, text.indexOf('\n|}', i));
  tab = tab.replace(/<ref[^>]*\/>|<ref[^>]*>[\s\S]*?<\/ref>/gi, '');
  const out = {};
  const plain = (s) => s.replace(/^\s*(?:style|class|align)=[^|]*\|(?!\|)/, '')
    .replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, '$1').replace(/'{2,3}/g, '').trim();
  for (let row of tab.split('\n|-').slice(1)) {
    row = row.includes('\n') ? row.slice(row.indexOf('\n') + 1) : '';
    const cells = ('\n' + row.trim()).split(/\n\|\|?|\|\|/).map((c) => c.trim()).filter(Boolean);
    if (cells.length < 3 || cells[0].startsWith('!')) continue;
    const sym = cells[0];
    const m = sym.match(/\{\{[^{}|]*\|\s*([A-Za-z0-9.\-]+)\s*(?:\|[^{}]*)?\}\}/) || sym.match(/\[\[(?:[^|\]]*\|)?([A-Z0-9.\-]+)\]\]/)
      || sym.match(/^([A-Z0-9.\-]+)$/);
    if (!m) continue;
    out[m[1].toUpperCase().replace(/\./g, '-')] = [plain(cells[1]), plain(cells[2]), cells[3] ? plain(cells[3]) : ''];
  }
  return out;
}
/** /index?which=sp500|sp400: the members, read from Wikipedia at most every 12 hours; the last good copy kept 60 days. */
async function indexMembers(env, ctx, cors, url) {
  const which = url.searchParams.get('which');
  const ix = INDEXES[which];
  if (!ix) return json({ error: 'Unknown index.' }, 404, cors);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const freshKey = new Request(`https://relay.cache/index2/${which}`);
  const keptKey = new Request(`https://relay.cache/index2-kept/${which}`);
  const withCors = (res) => { const r = new Response(res.body, res); for (const [k, v] of Object.entries(cors)) r.headers.set(k, v); return r; };
  if (cache && !url.searchParams.has('fresh')) {
    const hit = await cache.match(freshKey);
    if (hit) return withCors(hit);
  }
  let members = null;
  let problem = '';
  try {
    const r = await fetch(`https://en.wikipedia.org/w/index.php?title=${ix.title}&action=raw`, {
      headers: { 'User-Agent': 'Chart Desk personal charting tool (index members, twice a day)' },
    });
    if (r.ok) {
      members = parseMembers(await r.text());
      if (Object.keys(members).length < ix.min) { problem = `the table gave only ${Object.keys(members).length} members`; members = null; }
    } else problem = `Wikipedia answered ${r.status}`;
  } catch (e) { problem = "couldn't reach Wikipedia"; }
  if (!members) {
    const kept = cache ? await cache.match(keptKey) : null;
    if (kept) return withCors(kept);
    return json({ error: `The ${which} members can't be read: ${problem}.` }, 502, cors);
  }
  const body = JSON.stringify({ which, readAt: new Date().toISOString(), members });
  const out = new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=43200' } });
  if (cache) {
    ctx?.waitUntil?.(cache.put(freshKey, out.clone()));
    ctx?.waitUntil?.(cache.put(keptKey, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=5184000' } })));
  }
  return withCors(out);
}

// ---------------------------------------------------------------- RS scores (S&P 500 and 400)
/**
 * The RS score of every S&P 500 and S&P 400 member (IBD's weighting, as in Fred6724's "RS Rating"):
 * 0.4 x P3 + 0.2 x P6 + 0.2 x P9 + 0.2 x P12, where Pn is today's adjusted close over the one n x 21 trading days ago.
 * The page ranks a stock's score among these (1 to 99). Worked out once a trading day, from five of EODHD's bulk
 * end-of-day answers (one per date, only the members' rows); SPY's history gives the trading days.
 */
const RS_LAGS = [0, 63, 126, 189, 252];
async function rsScores(env, ctx, cors, url) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const withCors = (res) => { const r = new Response(res.body, res); for (const [k, v] of Object.entries(cors)) r.headers.set(k, v); return r; };
  const token = encodeURIComponent(env.EODHD_API_TOKEN);
  // the trading days, from SPY (cached an hour)
  const from = new Date(Date.now() - 420 * 86400e3).toISOString().slice(0, 10);
  const spyUrl = `https://eodhd.com/api/eod/SPY.US?from=${from}&fmt=json`;
  const spyKey = new Request(`https://relay.cache/rs-spy/${from}`);
  let spy = cache ? await cache.match(spyKey) : null;
  let days;
  if (spy) days = await spy.json();
  else {
    meter(ctx, 'eod', 1, false);
    const r = await fetch(`${spyUrl}&api_token=${token}`);
    if (!r.ok) return json({ error: `EODHD answered ${r.status} for SPY's history.` }, 502, cors);
    days = (await r.json()).map((x) => x.date);
    if (cache) ctx?.waitUntil?.(cache.put(spyKey, new Response(JSON.stringify(days), { headers: { 'Cache-Control': 'public, max-age=3600' } })));
  }
  if (days.length < 260) return json({ error: 'Not enough trading days.' }, 502, cors);
  const dates = RS_LAGS.map((k) => days[days.length - 1 - k]);
  const key = new Request(`https://relay.cache/rs6/${dates[0]}`);
  // a session's closes are final once its evening is over (New York); only final ones are kept for good
  const nyNow = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' }).formatToParts(new Date());
  const nyDay = `${nyNow.find((x) => x.type === 'year').value}-${nyNow.find((x) => x.type === 'month').value}-${nyNow.find((x) => x.type === 'day').value}`;
  const final = (d) => d < nyDay || Number(nyNow.find((x) => x.type === 'hour').value) >= 20;
  if (!url.searchParams.has('fresh')) {
    if (cache) { const hit = await cache.match(key); if (hit) return withCors(hit); }
    // worked out once a day for every device and data centre: the kept result for this session
    // (before the session's closes are final: the latest working, for an hour)
    let kept = await keepGet(env, `rs/${dates[0]}`);
    if (!kept) {
      const now = await keepGet(env, `rsnow/${dates[0]}`);
      if (now && Date.now() - (JSON.parse(now).computedAt || 0) < 3600e3) kept = now;
    }
    if (kept) {
      const out = new Response(kept, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=172800' } });
      if (cache) ctx?.waitUntil?.(cache.put(key, out.clone()));
      return withCors(out);
    }
  }
  // the members
  const tickers = [];
  for (const which of ['sp500', 'sp400']) {
    const r = await indexMembers(env, ctx, {}, new URL(`https://relay/index?which=${which}`));
    if (!r.ok) return json({ error: `The ${which} members can't be read.` }, 502, cors);
    tickers.push(...Object.keys((await r.json()).members || {}));
  }
  const list = [...new Set([...tickers, 'SPY'])]; // SPY for each member's 3-month performance against it
  const closes = new Map(); // ticker -> [c0, c63, c126, c189, c252]
  // ticker -> [close, 250-day high, 50-day EMA, 200-day EMA, high, low, volume, 50-day average volume] (the latest
  // day's extended answer)
  const stats = {};
  let extFields = null;
  const adjRatio = new Map(); // ticker -> adjusted/raw close on each date: a jump means a split in the year
  for (let k = 0; k < dates.length; k++) {
    // each past session's closes are kept once fetched (a day's closes come back as the 3, 6, 9 and 12-month marks
    // in the months after): only the sessions not kept yet, and only the members missing from them, cost calls
    let rows = [];
    const keptDay = k > 0 ? await keepGet(env, `rsday/${dates[k]}`) : null;
    let want = list;
    if (keptDay) {
      const kd = JSON.parse(keptDay);
      for (const [code, [c, raw]] of Object.entries(kd)) rows.push({ code, adjusted_close: c, close: raw });
      want = list.filter((t) => !(t in kd));
    }
    if (want.length > 5 || (!keptDay && want.length)) {
      meter(ctx, 'bulk', 100 + want.length, false);
      const r = await fetch(`https://eodhd.com/api/eod-bulk-last-day/US?date=${dates[k]}&symbols=${encodeURIComponent(want.join(','))}${k === 0 ? '&filter=extended' : ''}&fmt=json&api_token=${token}`);
      if (!r.ok) {
        const why = r.status === 402 || r.status === 403 ? "your EODHD plan doesn't include bulk end-of-day prices" : `EODHD answered ${r.status}`;
        return json({ error: `RS scores can't be worked out: ${why}.` }, 502, cors);
      }
      const got = await r.json();
      rows = rows.concat(got);
      if (final(dates[k])) {
        const kd = keptDay ? JSON.parse(keptDay) : {};
        for (const x of got) { const c = Number(x.adjusted_close) || Number(x.close); if (x.code && c > 0) kd[x.code] = [Math.round(c * 1e4) / 1e4, Math.round((Number(x.close) || c) * 1e4) / 1e4]; }
        ctx?.waitUntil?.(keepPut(env, `rsday/${dates[k]}`, JSON.stringify(kd)));
      }
    }
    for (const x of rows) {
      if (k === 0 && x.code) {
        const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v) * 1e4) / 1e4 : null);
        // ... then the day's % change and the market value (for the sector heatmap)
        const chg = Number(x.change_p);
        const cap = Number(x.MarketCapitalization ?? x.market_capitalization);
        stats[x.code] = [n(x.close), n(x.hi_250d), n(x.ema_50d), n(x.ema_200d), n(x.high), n(x.low), n(x.volume), n(x.avgvol_50d),
          Number.isFinite(chg) ? Math.round(chg * 100) / 100 : null, Number.isFinite(cap) && cap > 0 ? Math.round(cap / 1e6) : null];
        if (!extFields) extFields = Object.keys(x);
      }
      const c = Number(x.adjusted_close) || Number(x.close);
      if (!x.code || !(c > 0)) continue;
      if (Number(x.close) > 0) {
        if (!adjRatio.has(x.code)) adjRatio.set(x.code, []);
        adjRatio.get(x.code).push(c / Number(x.close));
      }
      if (!closes.has(x.code)) closes.set(x.code, new Array(dates.length).fill(null));
      closes.get(x.code)[k] = c;
    }
  }
  const scores = {};
  const rel3 = {}; // 3-month performance against SPY, in %: a high rating with a big drop here is fading
  const spyC = closes.get('SPY');
  for (const [t, c] of closes) {
    if (t === 'SPY') continue;
    if (spyC && c[0] && c[1] && spyC[0] && spyC[1]) rel3[t] = Math.round(((c[0] / c[1]) / (spyC[0] / spyC[1]) - 1) * 1000) / 10;
    if (c.some((v) => v == null)) continue; // listed under a year
    scores[t] = Math.round((0.4 * c[0] / c[1] + 0.2 * c[0] / c[2] + 0.2 * c[0] / c[3] + 0.2 * c[0] / c[4]) * 1e4) / 1e4;
  }
  if (Object.keys(scores).length < 500) return json({ error: `Only ${Object.keys(scores).length} members had a year of prices.` }, 502, cors);
  // EODHD's 250-day high and averages aren't split-adjusted: after a split in the year, leave them out (the page
  // works them out from the stock's own adjusted history instead)
  for (const [t, r] of adjRatio) {
    if (stats[t] && r.length > 1 && Math.max(...r) / Math.min(...r) > 1.25) stats[t] = [stats[t][0], null, null, null, stats[t][4], stats[t][5], stats[t][6], null, stats[t][8], stats[t][9]];
  }
  // breadth: how many members closed above their 50-day and 200-day averages
  delete stats.SPY;
  const st = Object.values(stats);
  const above = (j) => st.filter((v) => v[0] && v[j] && v[0] > v[j]).length;
  const breadth = { n: st.filter((v) => v[0] && v[2]).length, above50: above(2), above200: above(3) };
  const out = new Response(JSON.stringify({ asOf: dates[0], dates, universe: 'S&P 500 and S&P 400', scores, rel3, stats, breadth, extFields }), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=172800' },
  });
  if (cache) ctx?.waitUntil?.(cache.put(key, out.clone()));
  if (!final(dates[0])) {
    const text = JSON.stringify({ ...JSON.parse(await out.clone().text()), computedAt: Date.now() });
    if (text.length < 120000) ctx?.waitUntil?.(keepPut(env, `rsnow/${dates[0]}`, text));
  } else {
    const text = await out.clone().text();
    if (text.length < 120000) ctx?.waitUntil?.(keepPut(env, `rs/${dates[0]}`, text));
    // a year and a half of kept sessions is all the 12-month mark needs
    const before = new Date(Date.now() - 400 * 86400e3).toISOString().slice(0, 10);
    ctx?.waitUntil?.(usageStore(env).fetch(new Request(`https://usage/keep-prune?prefix=rsday/&before=${before}`)).catch(() => {}));
    ctx?.waitUntil?.(usageStore(env).fetch(new Request(`https://usage/keep-prune?prefix=rs/&before=${dates[0]}`)).catch(() => {}));
    ctx?.waitUntil?.(usageStore(env).fetch(new Request(`https://usage/keep-prune?prefix=rsnow/&before=${dates[0]}`)).catch(() => {}));
  }
  return withCors(out);
}

// ---------------------------------------------------------------- your setup, for every device
/**
 * GET /prefs: every saved item, { items: { key: { v, t } } }. POST /prefs { items }: keeps each item whose time is
 * newer than the one held (the latest change wins, item by item: one symbol's drawings, one setting group). Only the
 * page's own keys are taken; the relay address and access key never come here (the page keeps those on each device).
 */
const PREF_KEY = /^(settings|scan|magnet|books\.seen|lists\.[a-z]+|recent\.[a-z]+|searches\.[a-z]+|drawings\.[A-Za-z0-9._\-^=:]{1,40})$/;
const memPrefs = new Map(); // the local dev server, which has no Durable Object
async function prefs(request, env, cors) {
  if (env.PREFS) {
    const res = await env.PREFS.get(env.PREFS.idFromName('prefs')).fetch(request);
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  }
  return prefsOn({ list: async () => memPrefs, get: async (keys) => new Map(keys.filter((k) => memPrefs.has(k)).map((k) => [k, memPrefs.get(k)])), put: async (o) => { for (const [k, v] of Object.entries(o)) memPrefs.set(k, v); } }, request, cors);
}
async function prefsOn(storage, request, cors = {}) {
  if (request.method === 'GET') {
    const all = await storage.list();
    return json({ items: Object.fromEntries(all) }, 200, cors);
  }
  const text = await request.text();
  if (text.length > 2e6) return json({ error: 'Too large.' }, 413, cors);
  let body;
  try { body = JSON.parse(text); } catch { return json({ error: 'Not JSON.' }, 400, cors); }
  const items = body?.items && typeof body.items === 'object' ? body.items : {};
  const keys = Object.keys(items).filter((k) => PREF_KEY.test(k)).slice(0, 120);
  const held = await storage.get(keys);
  const put = {};
  for (const k of keys) {
    const it = items[k];
    if (!it || typeof it.t !== 'number' || JSON.stringify(it.v ?? null).length > 120000) continue;
    const old = held.get(k);
    if (!old || it.t > old.t) put[k] = { v: it.v ?? null, t: it.t };
  }
  if (Object.keys(put).length) await storage.put(put);
  return json({ saved: Object.keys(put).length }, 200, cors);
}
export class Prefs {
  constructor(state) { this.storage = state.storage; }
  fetch(request) { return prefsOn(this.storage, request); }
}


// ---------------------------------------------------------------- pre-market and after-hours prices
/**
 * /ext?s=AAPL,SNDK (US tickers, at most 50): each one's latest extended-hours trade from EODHD's US quote (delayed),
 * { T: { p, t, v, base, baseDate } } where base is the regular close it moved from. Kept a minute.
 */
async function extQuotes(env, ctx, cors, url) {
  const syms = [...new Set(String(url.searchParams.get('s') || '').split(',').map((x) => x.trim().toUpperCase()).filter((x) => /^[A-Z0-9.\-]{1,12}$/.test(x)))].sort().slice(0, 50);
  if (!syms.length) return json({}, 200, cors);
  // one cache entry a ticker, so a ticker fetched for the phone serves the desktop too
  const { got, missing } = await cachedEach('ext', syms);
  if (got.size) meter(ctx, 'ext', got.size, true);
  if (missing.length) {
    let res;
    meter(ctx, 'ext', missing.length, false);
    try {
      res = await fetch(`https://eodhd.com/api/us-quote-delayed?s=${encodeURIComponent(missing.map((x) => x + '.US').join(','))}&fmt=json&api_token=${encodeURIComponent(env.EODHD_API_TOKEN)}`);
    } catch { return json({ error: "The relay couldn't reach EODHD." }, 502, cors); }
    if (!res.ok) return json({ error: res.status === 402 || res.status === 403 ? "Your EODHD plan doesn't include extended-hours quotes." : `EODHD answered ${res.status}.` }, 502, cors);
    const data = (await res.json())?.data || {};
    const fresh = new Map(missing.map((t) => [t, null])); // none: kept as none, so it isn't asked again within the minute
    for (const [code, q] of Object.entries(data)) {
      const p = Number(q.ethPrice);
      const base = Number(q.previousClosePrice);
      if (!(p > 0) || !(base > 0)) continue;
      fresh.set(code.replace(/\.US$/, ''), { p, t: Number(q.ethTime) || null, v: Number(q.ethVolume) || 0, base, baseDate: String(q.previousCloseDate || '').slice(0, 10) });
    }
    putEach(ctx, 'ext', fresh, 60);
    for (const [t, v] of fresh) got.set(t, v);
  }
  const out = {};
  for (const t of syms) if (got.get(t)) out[t] = got.get(t);
  return json(out, 200, cors);
}

// ---------------------------------------------------------------- delayed quotes, one cache entry a ticker
/**
 * /api/real-time/T?s=A,B: EODHD's delayed quotes, always answered as a list. Each ticker is kept on its own for
 * QUOTE_TTL seconds, so the phone and the desktop (asking for different lists) share what either fetched.
 */
async function realTime(env, ctx, cors, url) {
  const first = decodeURIComponent(url.pathname.split('/')[3] || '');
  const want = [...new Set([first, ...String(url.searchParams.get('s') || '').split(',')].map((x) => x.trim()).filter((x) => /^[A-Za-z0-9.\-_^]{1,24}$/.test(x)))];
  if (!want.length) return json([], 200, cors);
  // Treasury yields from their own sources; everything else from EODHD
  const bonds = want.filter(bondOf).length ? await bondQuotes(ctx, want.filter(bondOf)) : new Map();
  const { got, missing } = await cachedEach('rt', want.filter((x) => !bondOf(x)));
  for (const [k, v] of bonds) got.set(k, v);
  if (got.size) meter(ctx, 'real-time', got.size, true);
  for (let i = 0; i < missing.length; i += 15) {
    const chunk = missing.slice(i, i + 15);
    const up = new URL(`https://eodhd.com/api/real-time/${encodeURIComponent(chunk[0])}`);
    if (chunk.length > 1) up.searchParams.set('s', chunk.slice(1).join(','));
    up.searchParams.set('fmt', 'json');
    up.searchParams.set('api_token', env.EODHD_API_TOKEN);
    meter(ctx, 'real-time', chunk.length, false);
    let res;
    try { res = await fetch(up.toString(), { headers: { Accept: 'application/json' } }); } catch { return json({ error: "The relay couldn't reach EODHD. Try again in a minute." }, 502, cors); }
    if (!res.ok) {
      const reason = res.status === 402 || res.status === 403 ? 'EODHD refused this request. Your plan may not include this data.'
        : res.status === 429 ? "You've reached your EODHD request limit for now." : `EODHD answered ${res.status}.`;
      return json({ error: reason }, 502, cors);
    }
    const data = await res.json();
    const fresh = new Map();
    for (const q of Array.isArray(data) ? data : [data]) if (q?.code) fresh.set(q.code, q);
    putEach(ctx, 'rt', fresh, QUOTE_TTL);
    for (const [t, q] of fresh) got.set(t, q);
  }
  // EODHD answers in its own spelling of the code (e.g. BTC-USD.CC); match on that, keeping the order asked
  const out = [];
  for (const t of want) { const q = got.get(t) || [...got.values()].find((x) => x?.code?.toUpperCase() === t.toUpperCase()); if (q) out.push(q); }
  return json(out, 200, cors);
}
// ---------------------------------------------------------------- US Treasury yields (not in the EODHD plan)
/**
 * The 5, 10 and 30-year US Treasury yields, answered in EODHD's own shapes under the codes US05Y.GBOND, US10Y.GBOND
 * and US30Y.GBOND, so the page treats them like any symbol. EODHD's plan carries only their previous close, so: the
 * live yield from CNBC's quote service (Tradeweb, real time), else Yahoo's Cboe yield indices (^FVX, ^TNX, ^TYX);
 * daily history from Yahoo, else the Federal Reserve's FRED (closes only). Free, no keys; public market data only.
 */
const BONDS = {
  US05Y: { cnbc: 'US5Y', yahoo: '^FVX', fred: 'DGS5', name: 'US 5-Year Treasury Yield' },
  US10Y: { cnbc: 'US10Y', yahoo: '^TNX', fred: 'DGS10', name: 'US 10-Year Treasury Yield' },
  US30Y: { cnbc: 'US30Y', yahoo: '^TYX', fred: 'DGS30', name: 'US 30-Year Treasury Yield' },
};
const BOND_UA = { 'User-Agent': 'Mozilla/5.0 (compatible; chart-desk relay)', Accept: 'application/json,text/csv,*/*' };
/** 'US10Y.GBOND' (or US5Y.GBOND) -> 'US10Y', or null for anything else. */
function bondOf(code) {
  const m = String(code || '').toUpperCase().match(/^US0?(\d{1,2})Y\.GBOND$/);
  const k = m ? `US${m[1].padStart(2, '0')}Y` : null;
  return k && BONDS[k] ? k : null;
}
const pctNum = (s) => { const v = Number(String(s ?? '').replace(/[%+,]/g, '')); return Number.isFinite(v) ? v : null; };
/** Each yield's latest quote, EODHD's real-time shape, by its code as asked. Kept 30 seconds for every device. */
async function bondQuotes(ctx, codes) {
  const { got, missing } = await cachedEach('bq', codes);
  if (!missing.length) return got;
  const fresh = new Map();
  const quote = (code, close, prev, t, o, h, l) => {
    if (!(close > 0)) return;
    const pc = prev > 0 ? prev : null;
    fresh.set(code, { code, timestamp: Math.floor(t), gmtoffset: 0, open: o ?? close, high: h ?? close, low: l ?? close, close, volume: 0,
      previousClose: pc ?? 'NA', change: pc ? +(close - pc).toFixed(4) : 'NA', change_p: pc ? +((close / pc - 1) * 100).toFixed(4) : 'NA' });
  };
  try {
    const syms = missing.map((c) => BONDS[bondOf(c)].cnbc).join('|');
    const r = await fetch(`https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=${encodeURIComponent(syms)}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json`, { headers: BOND_UA });
    const list = r.ok ? (await r.json())?.FormattedQuoteResult?.FormattedQuote || [] : [];
    for (const code of missing) {
      const q = list.find((x) => x?.symbol === BONDS[bondOf(code)].cnbc);
      const t = Date.parse(q?.last_time || '');
      if (q && Number.isFinite(t)) quote(code, pctNum(q.last), pctNum(q.previous_day_closing), t / 1000, pctNum(q.open), pctNum(q.high), pctNum(q.low));
    }
  } catch { /* Yahoo next */ }
  for (const code of missing.filter((c) => !fresh.has(c))) {
    try {
      const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(BONDS[bondOf(code)].yahoo)}?interval=1d&range=1d`, { headers: BOND_UA });
      const m = r.ok ? (await r.json())?.chart?.result?.[0]?.meta : null;
      if (m) quote(code, m.regularMarketPrice, m.chartPreviousClose ?? m.previousClose, m.regularMarketTime, null, m.regularMarketDayHigh, m.regularMarketDayLow);
    } catch { /* none */ }
  }
  putEach(ctx, 'bq', fresh, 30);
  for (const [k, v] of fresh) got.set(k, v);
  return got;
}
/** /api/eod/US10Y.GBOND: daily yields from `from` on, EODHD's shape (no volume). Kept an hour. */
async function bondEod(ctx, cors, url, code) {
  const b = BONDS[bondOf(code)];
  const from = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('from') || '') ? url.searchParams.get('from') : '1990-01-01';
  const cache = typeof caches !== 'undefined' ? caches.default : memCache;
  const key = new Request(`https://relay.cache/bondeod1/${bondOf(code)}/${from}`);
  const hit = await cache.match(key);
  if (hit) { const r = new Response(hit.body, hit); for (const [k, v] of Object.entries(cors)) r.headers.set(k, v); return r; }
  let rows = [];
  try {
    const p1 = Math.floor(Date.parse(`${from}T00:00:00Z`) / 1000);
    const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(b.yahoo)}?interval=1d&period1=${p1}&period2=${Math.floor(Date.now() / 1000)}`, { headers: BOND_UA });
    const res = r.ok ? (await r.json())?.chart?.result?.[0] : null;
    const q = res?.indicators?.quote?.[0];
    const off = res?.meta?.gmtoffset || 0;
    (res?.timestamp || []).forEach((t, i) => {
      const c = q?.close?.[i];
      if (!(c > 0)) return;
      const date = new Date((t + off) * 1000).toISOString().slice(0, 10);
      const row = { date, open: q.open?.[i] ?? c, high: q.high?.[i] ?? c, low: q.low?.[i] ?? c, close: c, adjusted_close: c, volume: 0 };
      if (rows.length && rows[rows.length - 1].date === date) rows[rows.length - 1] = row; else rows.push(row);
    });
  } catch { rows = []; }
  if (rows.length < 5) {
    try {
      const r = await fetch(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${b.fred}&cosd=${from}`, { headers: BOND_UA });
      const csv = r.ok ? await r.text() : '';
      rows = csv.trim().split('\n').slice(1).map((l) => l.split(',')).filter(([d, v]) => d >= from && Number(v) > 0)
        .map(([date, v]) => ({ date, open: +v, high: +v, low: +v, close: +v, adjusted_close: +v, volume: 0 }));
    } catch { rows = []; }
  }
  if (!rows.length) return json({ error: "The relay couldn't reach a source for Treasury yields." }, 502, cors);
  const body = new Response(JSON.stringify(rows), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' } });
  ctx.waitUntil(cache.put(key, body.clone()));
  for (const [k, v] of Object.entries(cors)) body.headers.set(k, v);
  return body;
}
const eachKey = (kind, t) => new Request(`https://relay.cache/${kind}1/${encodeURIComponent(t)}`);
async function cachedEach(kind, tickers) {
  const cache = typeof caches !== 'undefined' ? caches.default : memCache;
  const got = new Map();
  const missing = [];
  await Promise.all(tickers.map(async (t) => {
    const hit = await cache.match(eachKey(kind, t));
    if (hit) got.set(t, await hit.json()); else missing.push(t);
  }));
  missing.sort((a, b) => tickers.indexOf(a) - tickers.indexOf(b));
  return { got, missing };
}
function putEach(ctx, kind, items, ttl) {
  const cache = typeof caches !== 'undefined' ? caches.default : memCache;
  for (const [t, v] of items) {
    ctx.waitUntil(cache.put(eachKey(kind, t), new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` } })));
  }
}
/** The local dev server has no Cloudflare cache: a small one in memory, honouring max-age. */
const memCache = {
  m: new Map(),
  async match(req) {
    const e = this.m.get(req.url);
    if (!e || Date.now() > e.until) return undefined;
    return new Response(e.body, { headers: { 'Content-Type': 'application/json' } });
  },
  async put(req, res) {
    const age = Number((res.headers.get('Cache-Control') || '').match(/max-age=(\d+)/)?.[1] || 0);
    this.m.set(req.url, { body: await res.text(), until: Date.now() + age * 1000 });
  },
};

// ---------------------------------------------------------------- 15-minute bars (Alpaca)
/**
 * /bars?symbol=AAPL: the last 60 days of 15-minute bars, pre-market and after hours included, split-adjusted, from
 * Alpaca's free market data (the whole market's trades; the free plan stops 15 minutes short of now, which live trades
 * fill on the page). [[time (unix s), open, high, low, close, volume], ...]. Kept 2 minutes, for every device.
 */
async function alpacaBars(env, ctx, cors, url) {
  if (!env.ALPACA_KEY_ID || !env.ALPACA_SECRET_KEY) return json({ error: 'The 15-minute chart needs the Alpaca keys on the relay.' }, 501, cors);
  const sym = String(url.searchParams.get('symbol') || '').toUpperCase().replace(/-/g, '.'); // BRK-B is BRK.B there
  if (!/^[A-Z][A-Z0-9.]{0,9}$/.test(sym)) return json({ error: 'Which symbol?' }, 400, cors);
  const cache = typeof caches !== 'undefined' ? caches.default : memCache;
  const key = new Request(`https://relay.cache/bars15/${encodeURIComponent(sym)}`);
  const hit = await cache.match(key);
  if (hit) { const r = new Response(hit.body, hit); for (const [k, v] of Object.entries(cors)) r.headers.set(k, v); return r; }
  const u = new URL('https://data.alpaca.markets/v2/stocks/bars');
  u.searchParams.set('symbols', sym);
  u.searchParams.set('timeframe', '15Min');
  u.searchParams.set('start', new Date(Date.now() - 60 * 86400e3).toISOString());
  u.searchParams.set('feed', 'sip');
  u.searchParams.set('adjustment', 'split');
  u.searchParams.set('limit', '10000');
  const rows = [];
  let token = null;
  for (let page = 0; page < 5; page++) {
    if (token) u.searchParams.set('page_token', token);
    let r;
    try {
      r = await fetch(u.toString(), { headers: { 'APCA-API-KEY-ID': env.ALPACA_KEY_ID, 'APCA-API-SECRET-KEY': env.ALPACA_SECRET_KEY, Accept: 'application/json' } });
    } catch { return json({ error: "The relay couldn't reach Alpaca." }, 502, cors); }
    if (!r.ok) return json({ error: r.status === 401 || r.status === 403 ? 'Alpaca refused the keys.' : r.status === 429 ? 'Alpaca asked to slow down; try again in a minute.' : `Alpaca answered ${r.status}.` }, 502, cors);
    const j = await r.json();
    for (const b of j.bars?.[sym] || []) rows.push([Math.floor(Date.parse(b.t) / 1000), b.o, b.h, b.l, b.c, b.v]);
    token = j.next_page_token;
    if (!token) break;
  }
  await iexTail(env, sym, rows);
  const body = new Response(JSON.stringify(rows), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' } });
  ctx.waitUntil(cache.put(key, body.clone()));
  for (const [k, v] of Object.entries(cors)) body.headers.set(k, v);
  return body;
}

/**
 * Real-time prices from Alpaca's free IEX feed, many stocks in one call: for the minutes after the open, before the
 * delayed quotes catch up. /snap?symbols=SNAP,META -> { SNAP: { p, t, o, h, l, v, pc } } (price and time of the latest
 * trade, the day's bar so far, the previous close). &feed=overnight asks Alpaca's overnight feed instead (the 8 pm to 4 am
 ET session on Nasdaq and NYSE Arca, Sunday to Thursday nights). Cached 15 seconds.
 */
async function alpacaSnap(env, ctx, cors, url) {
  if (!env.ALPACA_KEY_ID || !env.ALPACA_SECRET_KEY) return json({ error: 'Needs the Alpaca keys on the relay.' }, 501, cors);
  const syms = [...new Set(String(url.searchParams.get('symbols') || '').toUpperCase().split(',').map((x) => x.trim().replace(/-/g, '.')).filter((x) => /^[A-Z][A-Z0-9.]{0,9}$/.test(x)))].sort();
  if (!syms.length || syms.length > 200) return json({ error: 'Give 1 to 200 symbols.' }, 400, cors);
  const cache = typeof caches !== 'undefined' ? caches.default : memCache;
  const feed = url.searchParams.get('feed') === 'overnight' ? 'overnight' : 'iex';
  const key = new Request(`https://relay.cache/snap1/${feed}/${encodeURIComponent(syms.join(','))}`);
  const hit = await cache.match(key);
  if (hit) { const r = new Response(hit.body, hit); for (const [k, v] of Object.entries(cors)) r.headers.set(k, v); return r; }
  let j;
  try {
    const r = await fetch(`https://data.alpaca.markets/v2/stocks/snapshots?symbols=${encodeURIComponent(syms.join(','))}&feed=${feed}`, { headers: { 'APCA-API-KEY-ID': env.ALPACA_KEY_ID, 'APCA-API-SECRET-KEY': env.ALPACA_SECRET_KEY, Accept: 'application/json' } });
    if (!r.ok) return json({ error: `Alpaca answered ${r.status}.` }, 502, cors);
    j = await r.json();
  } catch { return json({ error: "The relay couldn't reach Alpaca." }, 502, cors); }
  const out = {};
  for (const [sym, x] of Object.entries(j || {})) {
    if (!x?.latestTrade?.p) continue;
    out[sym.replace(/\./g, '-')] = { p: x.latestTrade.p, t: Math.floor(Date.parse(x.latestTrade.t) / 1000), o: x.dailyBar?.o, h: x.dailyBar?.h, l: x.dailyBar?.l, v: x.dailyBar?.v, d: x.dailyBar?.t ? Math.floor(Date.parse(x.dailyBar.t) / 1000) : null, pc: x.prevDailyBar?.c };
  }
  const body = new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=15' } });
  ctx.waitUntil(cache.put(key, body.clone()));
  for (const [k, v] of Object.entries(cors)) body.headers.set(k, v);
  return body;
}

/**
 * The whole market's (SIP) 1-minute bars from the last hour, which Alpaca's free plan gives 15 minutes late: each
 * stock's latest minute, for the extended hours IEX barely trades (after 5 pm, before 8 am; EODHD's extended quote
 * has gone stale). /late?symbols=SPY,NVDA -> { SPY: { p, t, v } } (that minute's close, its start in unix seconds,
 * the hour's volume). Cached a minute.
 */
async function alpacaLate(env, ctx, cors, url) {
  if (!env.ALPACA_KEY_ID || !env.ALPACA_SECRET_KEY) return json({ error: 'Needs the Alpaca keys on the relay.' }, 501, cors);
  const syms = [...new Set(String(url.searchParams.get('symbols') || '').toUpperCase().split(',').map((x) => x.trim().replace(/-/g, '.')).filter((x) => /^[A-Z][A-Z0-9.]{0,9}$/.test(x)))].sort();
  if (!syms.length || syms.length > 200) return json({ error: 'Give 1 to 200 symbols.' }, 400, cors);
  const cache = typeof caches !== 'undefined' ? caches.default : memCache;
  const key = new Request(`https://relay.cache/late1/${encodeURIComponent(syms.join(','))}`);
  const hit = await cache.match(key);
  if (hit) { const r = new Response(hit.body, hit); for (const [k, v] of Object.entries(cors)) r.headers.set(k, v); return r; }
  const u = new URL('https://data.alpaca.markets/v2/stocks/bars');
  u.searchParams.set('symbols', syms.join(','));
  u.searchParams.set('timeframe', '1Min');
  u.searchParams.set('start', new Date(Date.now() - 61 * 60e3).toISOString());
  u.searchParams.set('end', new Date(Date.now() - 16 * 60e3).toISOString());
  u.searchParams.set('feed', 'sip');
  u.searchParams.set('limit', '10000');
  const out = {};
  let token = null;
  for (let page = 0; page < 3; page++) {
    if (token) u.searchParams.set('page_token', token);
    let j;
    try {
      const r = await fetch(u.toString(), { headers: { 'APCA-API-KEY-ID': env.ALPACA_KEY_ID, 'APCA-API-SECRET-KEY': env.ALPACA_SECRET_KEY, Accept: 'application/json' } });
      if (!r.ok) return json({ error: r.status === 429 ? 'Alpaca asked to slow down; try again in a minute.' : `Alpaca answered ${r.status}.` }, 502, cors);
      j = await r.json();
    } catch { return json({ error: "The relay couldn't reach Alpaca." }, 502, cors); }
    for (const [sym, bars] of Object.entries(j.bars || {})) {
      if (!bars?.length) continue;
      const k = sym.replace(/\./g, '-');
      const last = bars[bars.length - 1];
      const o = out[k] || (out[k] = { p: 0, t: 0, v: 0 });
      const t = Math.floor(Date.parse(last.t) / 1000);
      if (t >= o.t) { o.p = last.c; o.t = t; }
      for (const b of bars) o.v += b.v || 0;
    }
    token = j.next_page_token;
    if (!token) break;
  }
  const body = new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' } });
  ctx.waitUntil(cache.put(key, body.clone()));
  for (const [k, v] of Object.entries(cors)) body.headers.set(k, v);
  return body;
}

/**
 * Company news from Alpaca (free with the account): many stocks in one call. /news?symbols=MRVL,NVDA&days=7 ->
 * [{ id, t, h, s, src, u, sy }] newest first (time in seconds, headline, summary, source, link, the stocks tagged), at
 * most 300. Cached 5 minutes.
 */
async function alpacaNews(env, ctx, cors, url) {
  if (!env.ALPACA_KEY_ID || !env.ALPACA_SECRET_KEY) return json({ error: 'News needs the Alpaca keys on the relay.' }, 501, cors);
  const syms = [...new Set(String(url.searchParams.get('symbols') || '').toUpperCase().split(',').map((x) => x.trim().replace(/-/g, '.')).filter((x) => /^[A-Z][A-Z0-9.]{0,9}$/.test(x)))].sort();
  if (!syms.length || syms.length > 100) return json({ error: 'Give 1 to 100 symbols.' }, 400, cors);
  const days = Math.max(1, Math.min(90, Number(url.searchParams.get('days')) || 14));
  const cache = typeof caches !== 'undefined' ? caches.default : memCache;
  const key = new Request(`https://relay.cache/news1/${days}/${encodeURIComponent(syms.join(','))}`);
  const hit = await cache.match(key);
  if (hit) { const r = new Response(hit.body, hit); for (const [k, v] of Object.entries(cors)) r.headers.set(k, v); return r; }
  const u = new URL('https://data.alpaca.markets/v1beta1/news');
  u.searchParams.set('symbols', syms.join(','));
  u.searchParams.set('start', new Date(Date.now() - days * 86400e3).toISOString());
  u.searchParams.set('limit', '50');
  u.searchParams.set('sort', 'desc');
  const out = [];
  let token = null;
  for (let page = 0; page < 6; page++) {
    if (token) u.searchParams.set('page_token', token);
    let r;
    try {
      r = await fetch(u.toString(), { headers: { 'APCA-API-KEY-ID': env.ALPACA_KEY_ID, 'APCA-API-SECRET-KEY': env.ALPACA_SECRET_KEY, Accept: 'application/json' } });
    } catch { return json({ error: "The relay couldn't reach Alpaca." }, 502, cors); }
    if (!r.ok) return json({ error: r.status === 429 ? 'Alpaca asked to slow down; try again in a minute.' : `Alpaca answered ${r.status}.` }, 502, cors);
    const j = await r.json();
    for (const n of j.news || []) {
      out.push({ id: n.id, t: Math.floor(Date.parse(n.created_at) / 1000), h: String(n.headline || '').slice(0, 300), s: String(n.summary || '').slice(0, 600), src: n.source || '', u: n.url || '', sy: (n.symbols || []).slice(0, 12) });
    }
    token = j.next_page_token;
    if (!token) break;
  }
  const body = new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } });
  ctx.waitUntil(cache.put(key, body.clone()));
  for (const [k, v] of Object.entries(cors)) body.headers.set(k, v);
  return body;
}

/**
 * The free SIP bars stop 15 minutes back, so the newest bars come from IEX, which is free and real time: their open,
 * high, low and close as they are (IEX's prices track the whole market's closely), and their volume scaled up by how
 * much more the whole market traded than IEX over the last day's shared bars. The bar SIP has only part of takes the
 * IEX bar's later high, low and close. Bars from IEX carry a 7th field, 1.
 */
async function iexTail(env, sym, rows) {
  if (!rows.length) return;
  const u = new URL('https://data.alpaca.markets/v2/stocks/bars');
  u.searchParams.set('symbols', sym);
  u.searchParams.set('timeframe', '15Min');
  u.searchParams.set('start', new Date(Date.now() - 2 * 86400e3).toISOString());
  u.searchParams.set('feed', 'iex');
  u.searchParams.set('adjustment', 'split');
  u.searchParams.set('limit', '1000');
  let iex;
  try {
    const r = await fetch(u.toString(), { headers: { 'APCA-API-KEY-ID': env.ALPACA_KEY_ID, 'APCA-API-SECRET-KEY': env.ALPACA_SECRET_KEY, Accept: 'application/json' } });
    if (!r.ok) return;
    iex = ((await r.json()).bars?.[sym] || []).map((b) => [Math.floor(Date.parse(b.t) / 1000), b.o, b.h, b.l, b.c, b.v]);
  } catch { return; }
  if (!iex.length) return;
  const sip = new Map(rows.map((r) => [r[0], r]));
  const lastT = rows[rows.length - 1][0];
  let sv = 0;
  let iv = 0;
  for (const b of iex) {
    const s = sip.get(b[0]);
    if (s && b[0] < lastT) { sv += s[5]; iv += b[5]; }
  }
  const scale = iv > 0 && sv > iv ? sv / iv : 1;
  for (const b of iex) {
    if (b[0] < lastT) continue;
    if (b[0] === lastT) {
      const s = rows[rows.length - 1];
      s[2] = Math.max(s[2], b[2]);
      s[3] = Math.min(s[3], b[3]);
      s[4] = b[4];
      s[5] = Math.max(s[5], Math.round(b[5] * scale));
      continue;
    }
    rows.push([b[0], b[1], b[2], b[3], b[4], Math.round(b[5] * scale), 1]);
  }
}

// ---------------------------------------------------------------- the usage meter
/**
 * Every EODHD call the relay makes (or would have made, when its cache answered), counted in EODHD's own units, by
 * hour (UTC), device (phone or desktop), reason (the page's _why) and endpoint. Counted here for a few seconds, then
 * added to the USAGE Durable Object; kept 14 days. GET /usage reads it, with EODHD's own count for the day.
 */
const tally = { rows: new Map(), last: 0 };
function meter(ctx, endpoint, calls, cached) {
  const tag = ctx?.tag;
  if (!tag || !(calls > 0)) return;
  const k = [new Date().toISOString().slice(0, 13), tag.c, tag.why || '-', endpoint, cached ? 'cache' : 'eodhd'].join('|');
  const row = tally.rows.get(k) || [0, 0];
  row[0] += 1;
  row[1] += calls;
  tally.rows.set(k, row);
  if (Date.now() - tally.last < 10e3) return;
  tally.last = Date.now();
  const batch = [...tally.rows];
  tally.rows.clear();
  ctx.waitUntil(usageStore(ctx.env).fetch(new Request('https://usage/add', { method: 'POST', body: JSON.stringify(batch) })).catch(() => {}));
}
const clean = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 16);
const memUsage = new Map();
function usageStore(env) {
  if (env?.USAGE) return env.USAGE.get(env.USAGE.idFromName('usage'));
  return { fetch: (req) => usageOn({ get: async (k) => memUsage.get(k), put: async (k, v) => { memUsage.set(k, v); }, list: async (o) => new Map([...memUsage].filter(([k]) => !o?.prefix || k.startsWith(o.prefix))), delete: async (k) => memUsage.delete(k) }, req) };
}
/** Read and write the relay's lasting data (JSON text), kept in the usage store. */
async function keepGet(env, k) {
  try { const r = await usageStore(env).fetch(new Request(`https://usage/keep?k=${encodeURIComponent(k)}`)); return r.ok ? await r.text() : null; } catch { return null; }
}
async function keepPut(env, k, text) {
  try { await usageStore(env).fetch(new Request(`https://usage/keep?k=${encodeURIComponent(k)}`, { method: 'POST', body: text })); } catch { /* next time */ }
}
async function usageOn(storage, request) {
  const url = new URL(request.url);
  // the relay's lasting data (the day's RS result, each day's closes): one copy for every device and data centre
  if (url.pathname === '/keep') {
    const k = url.searchParams.get('k') || '';
    if (!/^[a-z0-9:/._\-]{1,80}$/i.test(k)) return new Response('bad key', { status: 400 });
    if (request.method === 'POST') { await storage.put('k:' + k, await request.text()); return new Response('ok'); }
    const v = await storage.get('k:' + k);
    return v == null ? new Response('', { status: 404 }) : new Response(v, { headers: { 'Content-Type': 'application/json' } });
  }
  if (url.pathname === '/keep-prune') {
    // drop kept entries under a prefix older than a date (the key ends with the date)
    const prefix = 'k:' + (url.searchParams.get('prefix') || '');
    const before = url.searchParams.get('before') || '';
    const all = await storage.list({ prefix });
    let n = 0;
    for (const k of all.keys()) if (k.slice(-10) < before) { await storage.delete(k); n++; }
    return new Response(String(n));
  }
  if (request.method === 'POST' && url.pathname === '/add') {
    const batch = await request.json();
    const byDay = new Map();
    for (const [k, [n, calls]] of batch) {
      const day = k.slice(0, 10);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push([k.slice(11), n, calls]);
    }
    for (const [day, rows] of byDay) {
      const d = (await storage.get('d:' + day)) || {};
      for (const [k, n, calls] of rows) { const r = d[k] || [0, 0]; r[0] += n; r[1] += calls; d[k] = r; }
      await storage.put('d:' + day, d);
    }
    // keep two weeks
    const cutoff = new Date(Date.now() - 14 * 86400e3).toISOString().slice(0, 10);
    for (const k of (await storage.list({ prefix: 'd:' })).keys()) if (k.startsWith('d:') && k.slice(2) < cutoff) await storage.delete(k);
    return new Response('ok');
  }
  const days = Math.min(14, Math.max(1, Number(url.searchParams.get('days')) || 2));
  const out = {};
  for (let i = 0; i < days; i++) {
    const day = new Date(Date.now() - i * 86400e3).toISOString().slice(0, 10);
    out[day] = (await storage.get('d:' + day)) || {};
  }
  return new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json' } });
}
export class Usage {
  constructor(state) { this.storage = state.storage; }
  fetch(request) { return usageOn(this.storage, request); }
}
/** GET /usage?days=2: the meter, by day ("hour|device|reason|endpoint|cache or eodhd": [requests, calls]), and EODHD's own count. */
async function usage(env, ctx, cors, request) {
  const days = new URL(request.url).searchParams.get('days') || '2';
  // what's still being counted here goes in first
  if (tally.rows.size) { const batch = [...tally.rows]; tally.rows.clear(); tally.last = Date.now(); await usageStore(env).fetch(new Request('https://usage/add', { method: 'POST', body: JSON.stringify(batch) })).catch(() => {}); }
  const meterRes = await usageStore(env).fetch(new Request(`https://usage/?days=${encodeURIComponent(days)}`));
  const out = { days: await meterRes.json(), eodhd: null };
  try {
    const r = await fetch(`https://eodhd.com/api/user?api_token=${encodeURIComponent(env.EODHD_API_TOKEN)}&fmt=json`);
    if (r.ok) {
      const u = await r.json();
      out.eodhd = { used: Number(u.apiRequests) || 0, limit: Number(u.dailyRateLimit) || null, date: u.apiRequestsDate || null, extra: Number(u.extraLimit) || 0 };
    }
  } catch { /* the meter alone */ }
  return json(out, 200, cors);
}
