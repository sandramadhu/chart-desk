// Data sources. Each provider answers the same four questions:
//   raw(code, res)  -> source rows for res 'd' | '1h' | '5m', oldest first
//   quotes(codes)   -> latest price per symbol
//   search(text)    -> symbols matching the text
//   live            -> whether quotes change (and should be polled)
// Symbols are EODHD codes: AAPL.US, EURUSD.FOREX, BTC-USD.CC.

export const TIMEFRAMES = {
  '5m': { id: '5m', src: '5m', intraday: true, sec: 300 },
  // Studio's 15-minute chart: Alpaca's 15-minute bars through the relay, pre-market and after hours included (rth: the
  // regular session only, when Ext is off)
  '15m': { id: '15m', src: '15a', intraday: true, sec: 900, rth: false },
  '1h': { id: '1h', src: '1h', intraday: true, sec: 3600 },
  '4h': { id: '4h', src: '1h', intraday: true, sec: 14400, agg: '4h' },
  D: { id: 'D', src: 'd', sec: 86400 },
  W: { id: 'W', src: 'd', sec: 604800, agg: 'w' },
  M: { id: 'M', src: 'd', sec: 2629800, agg: 'm' },
};

export const ticker = (code) => {
  const i = code.lastIndexOf('.');
  return i > 0 ? code.slice(0, i) : code;
};

/** What a person types ("spy", "eurusd.forex") as an EODHD code. */
export function normalizeCode(text) {
  const s = String(text || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!s) return '';
  return s.includes('.') ? s : `${s}.US`;
}

const num = (v) => (typeof v === 'number' ? v : v == null || v === 'NA' ? NaN : Number(v));
const pos = (v) => { const n = num(v); return n > 0 ? n : NaN; }; // a price: a 0 is none
const validRow = (r) => [r.open, r.high, r.low, r.close].every(Number.isFinite);

function fromArrays(rows) {
  return rows.map((r) => ({ time: r[0], open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] || 0, adj: r[6] }));
}

/** Bundled history (for the preview, or for trying the app without a key). */
export class SampleProvider {
  constructor(base = './sample/') {
    this.base = base;
    this.kind = 'sample';
    this.live = false;
    this.cache = new Map();
  }
  async init() {
    const r = await fetch(this.base + 'manifest.json');
    if (!r.ok) throw new Error('No sample data is bundled with this copy. Connect EODHD in Settings.');
    this.manifest = await r.json();
    this.asOf = this.manifest.asOf;
    return this;
  }
  meta() {
    return Object.fromEntries(this.manifest.symbols.map((s) => [s.code, s]));
  }
  defaultLists() {
    return this.manifest.lists;
  }
  raw(code, res) {
    const key = code + '|' + res;
    if (!this.cache.has(key)) {
      const p = fetch(`${this.base}${encodeURIComponent(code)}_${res}.json`)
        .then((r) => {
          if (!r.ok) throw new Error(`${ticker(code)} isn't in the sample data. Connect EODHD in Settings for any symbol.`);
          return r.json();
        })
        .then(fromArrays);
      p.catch(() => this.cache.delete(key));
      this.cache.set(key, p);
    }
    return this.cache.get(key);
  }
  async quotes(codes) {
    const out = [];
    for (const code of codes) {
      try {
        const d = await this.raw(code, 'd');
        const last = d[d.length - 1];
        const prev = d[d.length - 2] || last;
        out.push({
          code, price: last.close, prevClose: prev.close, change: last.close - prev.close,
          changeP: ((last.close - prev.close) / prev.close) * 100,
          open: last.open, high: last.high, low: last.low, volume: last.volume, time: last.time,
          sessionClose: true,
        });
      } catch { /* not bundled */ }
    }
    return out;
  }
  async search(text, { type = '' } = {}) {
    const q = String(text || '').trim().toLowerCase();
    return this.manifest.symbols.filter((s) => !q || s.code.toLowerCase().includes(q) || s.name.toLowerCase().includes(q));
  }
}

/** EODHD, through your relay (relay/worker.js), which holds the API key. */
export class EodhdProvider {
  constructor({ url, key }) {
    this.base = (url || '').trim().replace(/\/+$/, '') || location.origin;
    this.key = key || '';
    this.kind = 'eodhd';
    this.live = true;
    this.cache = new Map();
  }
  async init() {
    return this;
  }
  meta() {
    return {};
  }
  defaultLists() {
    return [
      { id: 'core', name: 'Core', codes: ['SPY.US', 'QQQ.US', 'IWM.US', 'DIA.US', 'AAPL.US', 'MSFT.US', 'NVDA.US', 'AMZN.US', 'GLD.US', 'TLT.US'] },
      { id: 'macro', name: 'Macro', codes: ['SPY.US', 'TLT.US', 'GLD.US', 'USO.US', 'EURUSD.FOREX', 'USDJPY.FOREX', 'BTC-USD.CC'] },
    ];
  }
  /**
   * Calls that reach Finnhub through the relay (Finnhub's free plan allows about 60 a minute) wait their turn: at most
   * one every 1.5 seconds, 40 a minute, from this page.
   */
  finnhub(path, params = {}, { slow = false } = {}) {
    const run = () => this.get(path, params);
    // two lanes under Finnhub's 60 a minute: what you're looking at, 1.5 s apart; background checks (the news for
    // earnings dates), 4 s apart, so they never hold up the first
    const lane = slow ? 'fhSlowNext' : 'fhNext';
    const gap = slow ? 4000 : 1500;
    const at = Math.max(Date.now(), (this[lane] || 0));
    this[lane] = at + gap;
    return new Promise((resolve) => setTimeout(resolve, at - Date.now())).then(run);
  }
  /** POST JSON to the relay (only /prefs takes it). */
  async post(path, body, keepalive = false) {
    const res = await fetch(this.base + path, {
      method: 'POST', keepalive,
      headers: { 'X-Access-Key': this.key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`The relay answered ${res.status}.`);
    return res.json();
  }
  async get(path, params = {}) {
    let url;
    try {
      url = new URL(this.base + path);
    } catch {
      throw new Error('The relay address isn\'t a valid URL. Check it in Settings.');
    }
    for (const [k, v] of Object.entries(params)) if (v != null && v !== '') url.searchParams.set(k, v);
    // for the relay's usage meter: which device asked (the reason comes in params as _why)
    url.searchParams.set('_c', globalThis.matchMedia?.('(max-width: 640px)').matches ? 'phone' : 'desktop');
    let r;
    try {
      r = await fetch(url, { headers: { 'X-Access-Key': this.key } });
    } catch {
      throw new Error(`Couldn't reach the relay at ${url.host}. Check the address in Settings, and that the relay is running.`);
    }
    if (!r.ok) {
      let msg = '';
      try { msg = (await r.json()).error; } catch { /* not JSON */ }
      if (r.status === 401) msg = 'The relay refused the access key. Check it in Settings.';
      throw new Error(msg || `The relay answered ${r.status}.`);
    }
    return r.json();
  }
  /**
   * Daily history: the last 6 years by default (enough for 5-year returns, the 40-week average and a year of RS);
   * { full: true } for everything since 1995 (the monthly chart, All, or scrolling back). A full copy serves both.
   */
  raw(code, res, { full = false, why = '', short = false } = {}) {
    const ttl = res === 'd' ? 15 * 60e3 : 3 * 60e3;
    if (res === 'd') {
      const whole = this.cache.get(code + '|dfull');
      if (whole && Date.now() - whole.at < ttl) return whole.p;
      if (full) res = 'dfull';
    }
    const key = code + '|' + res;
    const hit = this.cache.get(key);
    // a trimmed copy (the last 300 days, kept for the list) serves the list, not a chart: that fetches again (the
    // relay keeps daily history until the evening, so it costs no EODHD call)
    if (hit && Date.now() - hit.at < ttl && (!hit.trimmed || short)) return hit.p;
    const previous = hit?.p;
    const now = Math.floor(Date.now() / 1000);
    const from = res === 'dfull' ? '1995-01-01' : new Date(Date.now() - 6 * 366 * 86400e3).toISOString().slice(0, 10);
    if (res === '15a' && !/\.US$/.test(code)) return Promise.reject(new Error('The 15-minute chart is for US stocks and ETFs.'));
    const p = (res === '15a'
      ? this.get('/bars', { symbol: ticker(code), _why: '15m' }).then((rows) =>
        rows.map(([t, o, h, l, c, v]) => ({ time: t, open: o, high: h, low: l, close: c, volume: v || 0 })).filter(validRow))
      : res === 'd' || res === 'dfull'
      ? this.get(`/api/eod/${encodeURIComponent(code)}`, { period: 'd', from, _why: why || 'history' }).then((rows) =>
        rows.map((r) => ({
          time: Date.parse(r.date + 'T00:00:00Z') / 1000, open: num(r.open), high: num(r.high), low: num(r.low),
          close: num(r.close), volume: num(r.volume) || 0, adj: num(r.adjusted_close),
        })).filter(validRow))
      : this.get(`/api/intraday/${encodeURIComponent(code)}`, {
        _why: why || 'intraday', interval: res, from: now - (res === '5m' ? 45 : 730) * 86400,
      }).then((rows) =>
        rows.map((r) => ({
          time: num(r.timestamp), open: num(r.open), high: num(r.high), low: num(r.low),
          close: num(r.close), volume: num(r.volume) || 0,
        })).filter(validRow)))
      .then(async (rows) => {
        if (!rows.length) throw new Error(`EODHD has no ${res === 'd' || res === 'dfull' ? 'daily' : res} prices for ${code}.`);
        // Bars built from live trades after EODHD's latest stay until EODHD catches up.
        // (fetching the full history: the 6-year copy may hold bars built from live trades too)
        const before = previous || (res === 'dfull' ? this.cache.get(code + '|d')?.p : null);
        const old = before ? await before.catch(() => null) : null;
        const lastT = rows[rows.length - 1].time;
        if (old) for (const r of old) if (r.time > lastT) rows.push(r);
        return rows;
      });
    p.catch(() => this.cache.delete(key));
    this.cache.set(key, { at: Date.now(), p });
    return p;
  }
  /**
   * Memory: stocks outside `keep` (the open one, the last few viewed, the benchmark) keep only their last 300 days
   * (the list's 20-day chart, RS, 52-week range and averages need no more); their full and intraday histories go.
   */
  trim(keep) {
    for (const [key, v] of this.cache) {
      const [code, res] = key.split('|');
      if (keep.has(code) || res === 'since') continue;
      if (res === 'd') {
        if (!v.trimmed) {
          v.p = v.p.then((rows) => rows.slice(-300));
          v.p.catch(() => this.cache.delete(key)); // a failed fetch stays a handled failure (fetched again next time)
          v.trimmed = true;
        }
      }
      else this.cache.delete(key);
    }
  }
  async quotes(codes, why = 'prices') {
    const out = [];
    const at = Date.now(); // when it was fetched: what's polled again, and when, goes by it
    for (let i = 0; i < codes.length; i += 15) {
      const chunk = codes.slice(i, i + 15);
      const data = await this.get(`/api/real-time/${encodeURIComponent(chunk[0])}`, { s: chunk.slice(1).join(','), _why: why });
      for (const q of Array.isArray(data) ? data : [data]) {
        const price = num(q.close);
        if (!q || !Number.isFinite(price)) continue;
        out.push({
          // a 0 open, high, low or previous close (EODHD's quote at the open, before its first trade) is no price
          code: q.code, price, prevClose: pos(q.previousClose), change: num(q.change), changeP: num(q.change_p),
          open: pos(q.open), high: pos(q.high), low: pos(q.low), volume: num(q.volume) || 0, time: num(q.timestamp), at,
        });
      }
    }
    await this.fillStale(out);
    for (const q of out) await this.fixPrev(q);
    return out;
  }
  /**
   * Real-time IEX prices for US stocks (Alpaca's free feed, through the relay): { TICKER: { p, t, o, h, l, v, d, pc } },
   * or null. feed 'overnight': the overnight session's (8 pm to 4 am ET) instead.
   */
  async snap(codes, feed = null) {
    const us = [...new Set(codes.filter((c) => /\.US$/.test(c)).map((c) => ticker(c)))];
    if (!us.length || this.noSnap) return null;
    try {
      const out = {};
      for (let i = 0; i < us.length; i += 200) Object.assign(out, await this.get('/snap', { symbols: us.slice(i, i + 200).join(','), feed, _why: 'snap' }));
      return out;
    } catch (err) {
      if (/Alpaca keys/.test(err.message)) this.noSnap = true; // no Alpaca keys on the relay: don't ask again
      return null;
    }
  }
  /**
   * The whole market's latest minute for US stocks, 15 minutes late (Alpaca's free SIP bars from the last hour, through
   * the relay): { TICKER: { p, t, v } }, or null. For the extended hours IEX barely trades.
   */
  async late(codes) {
    const us = [...new Set(codes.filter((c) => /\.US$/.test(c)).map((c) => ticker(c)))];
    if (!us.length || this.noSnap) return null;
    try {
      const out = {};
      for (let i = 0; i < us.length; i += 200) Object.assign(out, await this.get('/late', { symbols: us.slice(i, i + 200).join(','), _why: 'snap' }));
      return out;
    } catch { return null; }
  }
  /**
   * In the regular session, a US quote from before today's open (the delayed feed hasn't caught up: the first 15-20
   * minutes, or a stock it's slow on) takes the latest real-time trade from Alpaca's free IEX feed instead, with
   * yesterday's close for the change. Many stocks in one call; nothing when the relay has no Alpaca keys.
   */
  async fillStale(out) {
    const now = Date.now();
    const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
    const part = (k) => f.find((x) => x.type === k)?.value;
    const mins = Number(part('hour')) * 60 + Number(part('minute'));
    if (['Sat', 'Sun'].includes(part('weekday')) || mins < 570 || mins >= 960) return;
    const open = Math.floor((now - (mins - 570) * 60e3) / 60e3) * 60; // today's 9:30 ET, in seconds
    const stale = out.filter((q) => /\.US$/.test(q.code) && !(q.time >= open));
    if (!stale.length || this.noSnap) return;
    const snap = await this.snap(stale.map((q) => q.code));
    if (!snap) return;
    for (const q of stale) {
      const x = snap?.[ticker(q.code)];
      if (!x || !(x.p > 0) || !(x.t >= open - 1800) || !(x.pc > 0)) continue; // no trade since just before the open
      q.price = x.p;
      q.prevClose = x.pc;
      q.change = x.p - x.pc;
      q.changeP = (q.change / x.pc) * 100;
      if (x.d >= open - 86400 / 2) { q.open = x.o; q.high = x.h; q.low = x.l; }
      q.volume = undefined; // IEX's own volume is a sliver of the day's: the history's figure stands in
      q.time = x.t;
      q.src = 'iex';
    }
  }
  /**
   * After its end-of-day update EODHD sends some stocks' previous close as the day's own close (a change of 0.00%).
   * Take the previous close from the daily history already loaded (the list's 20-day charts load it), if it's here.
   */
  async fixPrev(q) {
    if (!Number.isFinite(q.time)) return;
    const hit = this.cache.get(q.code + '|d') || this.cache.get(q.code + '|dfull');
    const rows = hit ? await hit.p.catch(() => null) : null;
    if (!rows?.length) return;
    // the quote's own day (New York's, for US stocks); the previous close is the last daily close before it
    const ymd = /\.US$/.test(q.code) ? new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(q.time * 1000)) : null;
    const day = ymd ? Date.parse(ymd + 'T00:00:00Z') / 1000 : Math.floor(q.time / 86400) * 86400;
    const rolled = q.prevClose === q.price && q.change === 0;
    // EODHD can also send the close from two days back as the previous one after it rolls to a new day (a stale
    // change that sticks all morning): the history's close for the day before wins when they differ by over 0.3%
    if (!rolled) {
      let j = rows.length - 1;
      while (j >= 0 && rows[j].time >= day) j--;
      const hp = rows[j]?.close;
      if (!(hp > 0) || !(q.prevClose > 0) || Math.abs(hp / q.prevClose - 1) <= 0.003 || rows[j].time < day - 5 * 86400) return;
      // only when EODHD's figure is exactly the close a session earlier (so it's EODHD that's behind, not the history)
      if (!(rows[j - 1]?.close > 0) || Math.abs(rows[j - 1].close / q.prevClose - 1) > 0.0005) return;
      q.prevClose = hp;
      q.change = q.price - hp;
      q.changeP = (q.change / hp) * 100;
      return;
    }
    let i = rows.length - 1;
    while (i >= 0 && rows[i].time >= day) i--;
    const prev = rows[i]?.close;
    if (!(prev > 0) || prev === q.price || rows[i].time < day - 5 * 86400) return; // a history days old: no guess
    q.prevClose = prev;
    q.change = q.price - prev;
    q.changeP = (q.change / prev) * 100;
  }
  /** Daily rows from a date (the portfolio page: each traded stock since the books began), kept 15 minutes. */
  since(code, from) {
    const key = code + '|since|' + from;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < 15 * 60e3) return hit.p;
    const p = this.get(`/api/eod/${encodeURIComponent(code)}`, { period: 'd', from, _why: 'portfolio' }).then((rows) => rows.map((r) => ({
      time: Date.parse(r.date + 'T00:00:00Z') / 1000, open: num(r.open), high: num(r.high), low: num(r.low),
      close: num(r.close), volume: num(r.volume) || 0, adj: num(r.adjusted_close),
    })).filter(validRow));
    p.catch(() => this.cache.delete(key));
    this.cache.set(key, { at: Date.now(), p });
    return p;
  }
  async search(text, { type = '', exchange = '' } = {}) {
    const q = String(text || '').trim();
    if (!q) return [];
    const params = { limit: 20 };
    if (type) params.type = type;
    if (exchange) params.exchange = exchange;
    const rows = await this.get(`/api/search/${encodeURIComponent(q)}`, { ...params, _why: 'search' });
    return rows.map((r) => ({
      code: `${r.Code}.${r.Exchange}`, name: r.Name, exchange: r.Exchange, type: r.Type, currency: r.Currency,
    }));
  }
}
