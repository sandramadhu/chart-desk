// Checks the live price feed (Finnhub), directly and through the relay. Run by
// .github/workflows/check.yml. Prints what each feed sends; never the keys.
// Needs Node 22 (built-in WebSocket).
const env = process.env;
const SECRETS = [env.EODHD_API_KEY, env.CHARTS_ACCESS_KEY, env.FINNHUB_API_KEY].filter(Boolean);
const RELAY = (env.RELAY_URL || '').replace(/^http/, 'ws');
const redact = (s) => SECRETS.reduce((t, k) => t.split(k).join('***'), String(s));

function probe(url, symbols, waitMs, max = 8) {
  return new Promise((resolve) => {
    const out = { opened: false, messages: [], close: null, error: null };
    let ws;
    const done = () => { clearTimeout(timer); try { ws.close(); } catch { /* closed */ } resolve(out); };
    const timer = setTimeout(done, waitMs);
    try { ws = new WebSocket(url); } catch (e) { out.error = e.message; clearTimeout(timer); resolve(out); return; }
    ws.onopen = () => {
      out.opened = true;
      for (const symbol of symbols) ws.send(JSON.stringify({ type: 'subscribe', symbol }));
    };
    ws.onmessage = (e) => {
      const m = String(e.data);
      if (m.includes('"ping"')) return;
      out.messages.push(m.slice(0, 300));
      if (out.messages.length >= max) done();
    };
    ws.onerror = (e) => { out.error = e.message || 'connection error'; };
    ws.onclose = (e) => { out.close = `${e.code}${e.reason ? ' ' + e.reason : ''}`; clearTimeout(timer); resolve(out); };
  });
}

const checks = [];
const CRYPTO = ['BINANCE:BTCUSDT', 'COINBASE:BTC-USD'];
// Direct Finnhub checks would take the one connection Finnhub allows per key from the relay (and your open pages),
// so they run only when there's no relay to check.
if (env.FINNHUB_API_KEY && !RELAY) {
  const direct = `wss://ws.finnhub.io/?token=${encodeURIComponent(env.FINNHUB_API_KEY)}`;
  checks.push(['Finnhub direct: crypto (Binance BTCUSDT, Coinbase BTC-USD)', direct, CRYPTO, 25000]);
  checks.push(['Finnhub direct: US stocks (AAPL, SPY; quiet outside market hours)', direct, ['AAPL', 'SPY'], 8000]);
  checks.push(['Finnhub direct: forex (OANDA EUR_USD; closed Fri 5 pm to Sun 5 pm ET)', direct, ['OANDA:EUR_USD'], 10000]);
} else {
  console.log('No FINNHUB_API_KEY secret: skipping the direct Finnhub checks.');
}
if (RELAY) {
  const k = encodeURIComponent(env.CHARTS_ACCESS_KEY || '');
  checks.push(['Relay: Finnhub crypto', `${RELAY}/live?key=${k}`, CRYPTO, 25000]);
  checks.push(['Relay with a wrong key (should be refused)', `${RELAY}/live?key=wrong`, CRYPTO, 8000]);
}

for (const [label, url, symbols, wait] of checks) {
  const r = await probe(url, symbols, wait);
  const trades = r.messages.filter((m) => m.includes('"type":"trade"')).length;
  console.log(`\n== ${label}`);
  console.log(`   connected: ${r.opened ? 'yes' : 'no'}, trade messages: ${trades}${r.close ? `, closed ${r.close}` : ''}${r.error ? `, error: ${r.error}` : ''}`);
  for (const m of r.messages.slice(0, 4)) console.log('   ' + redact(m));
}
