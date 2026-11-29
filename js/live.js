// Live trades from Finnhub, through the relay (relay/worker.js connects with the
// Finnhub key). One connection, up to 50 symbols: US stocks, currencies, crypto.

const MAX_SYMBOLS = 50;

/** EODHD code -> Finnhub symbol, or null when the feed doesn't carry it. */
export function finnhubSymbol(code) {
  const i = code.lastIndexOf('.');
  if (i < 1) return null;
  const t = code.slice(0, i).toUpperCase();
  const ex = code.slice(i + 1).toUpperCase();
  if (ex === 'US') return t.replace(/-/g, '.');
  if (ex === 'FOREX' && /^[A-Z]{6}$/.test(t)) return `OANDA:${t.slice(0, 3)}_${t.slice(3)}`;
  if (ex === 'CC') {
    const m = t.match(/^([A-Z0-9]+)-USD$/);
    return m ? `COINBASE:${m[1]}-USD` : null;
  }
  return null;
}

const ERRORS = {
  'relay-no-key': 'The relay has no Finnhub key, so prices are delayed. Add FINNHUB_API_KEY to the repository secrets and redeploy.',
  'finnhub-refused': 'Finnhub refused the API key. Check FINNHUB_API_KEY.',
};

export class LiveFeed {
  /** opts: base (relay URL), key (access key), onTrade(code, price, volume, time), onStatus({ status, message }) */
  constructor(opts) {
    Object.assign(this, opts);
    this.want = new Map(); // finnhub symbol -> code
    this.subscribed = new Set();
    this.ws = null;
    this.retry = 0;
    this.failedOpens = 0;
    this.fatal = false;
    this.timer = null;
    this.state = { status: 'off', message: '' };
  }
  setStatus(status, message = '') {
    if (this.state.status === status && this.state.message === message) return;
    this.state = { status, message };
    this.onStatus?.(this.state);
  }
  /** Codes in priority order (open chart first); the first 50 the feed carries are streamed. */
  setCodes(codes) {
    const want = new Map();
    for (const code of codes) {
      const s = finnhubSymbol(code);
      if (s && !want.has(s) && want.size < MAX_SYMBOLS) want.set(s, code);
    }
    this.want = want;
    if (!want.size) { this.stop(); return; }
    if (this.fatal) return;
    if (!this.ws && !this.timer) this.connect();
    else this.sync();
  }
  /** Whether `code` is one the feed carries and is currently subscribed. */
  carries(code) {
    const s = finnhubSymbol(code);
    return !!s && this.want.get(s) === code;
  }
  connect() {
    clearTimeout(this.timer);
    this.timer = null;
    this.setStatus('connecting');
    let ws;
    try {
      ws = new WebSocket(`${this.base.replace(/^http/, 'ws')}/live?key=${encodeURIComponent(this.key)}`);
    } catch {
      this.setStatus('error', "The live feed address isn't valid.");
      return;
    }
    this.ws = ws;
    this.subscribed = new Set();
    let opened = false;
    let openedAt = 0;
    ws.onopen = () => {
      opened = true;
      openedAt = Date.now();
      this.failedOpens = 0;
      this.setStatus('live');
      this.sync();
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      this.handle(m);
    };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      if (this.fatal || !this.want.size) return;
      // only a connection that held 30 seconds resets the wait: one dropped at once backs off (2 s, 4 s ... 60 s)
      if (opened && Date.now() - openedAt > 30e3) this.retry = 0;
      if (!opened && ++this.failedOpens >= 3) {
        this.setStatus('error', "Couldn't open the live feed. Check the access key and that the relay is deployed.");
      }
      this.schedule();
    };
    ws.onerror = () => { /* onclose follows */ };
  }
  schedule() {
    clearTimeout(this.timer);
    const delay = Math.min(60e3, 2000 * 2 ** this.retry);
    this.retry = Math.min(this.retry + 1, 6);
    if (this.state.status !== 'error') this.setStatus('connecting');
    this.timer = setTimeout(() => { this.timer = null; if (this.want.size) this.connect(); }, delay);
  }
  handle(m) {
    if (m.type === 'trade' && Array.isArray(m.data)) {
      for (const t of m.data) {
        const code = this.want.get(t.s);
        const price = Number(t.p);
        if (code && Number.isFinite(price)) this.onTrade?.(code, price, Number(t.v) || 0, Number(t.t) / 1000);
      }
      return;
    }
    if (m.type === 'status') { // from the relay's shared connection to Finnhub
      if (m.status === 'live') this.setStatus('live');
      else if (m.status === 'reconnecting') this.setStatus('connecting', m.msg || '');
      return;
    }
    if (m.type === 'error') {
      const known = ERRORS[m.msg];
      this.setStatus('error', known || `Finnhub: ${m.msg || 'error'}`);
      if (known) {
        this.fatal = true;
        try { this.ws?.close(); } catch { /* closed */ }
      }
    }
  }
  sync() {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    for (const s of this.subscribed) if (!this.want.has(s)) ws.send(JSON.stringify({ type: 'unsubscribe', symbol: s }));
    for (const s of this.want.keys()) if (!this.subscribed.has(s)) ws.send(JSON.stringify({ type: 'subscribe', symbol: s }));
    this.subscribed = new Set(this.want.keys());
  }
  stop() {
    clearTimeout(this.timer);
    this.timer = null;
    const ws = this.ws;
    this.ws = null;
    try { ws?.close(); } catch { /* closed */ }
    this.setStatus('off');
  }
}
