// Checks that your EODHD plan streams live prices, directly and through the relay.
// Run by .github/workflows/check.yml. Prints what each feed sends; never the keys.
// Needs Node 22 (built-in WebSocket).
const TOKEN = process.env.EODHD_API_KEY || '';
const ACCESS = process.env.CHARTS_ACCESS_KEY || '';
const RELAY = (process.env.RELAY_URL || '').replace(/^http/, 'ws');
const redact = (s) => [TOKEN, ACCESS].filter(Boolean).reduce((t, k) => t.split(k).join('***'), String(s));

function probe(label, url, symbols, waitMs) {
  return new Promise((resolve) => {
    const out = { label, opened: false, messages: [], close: null, error: null };
    let ws;
    const done = () => { try { ws.close(); } catch { /* closed */ } resolve(out); };
    const timer = setTimeout(done, waitMs);
    try {
      ws = new WebSocket(url);
    } catch (e) {
      out.error = e.message;
      clearTimeout(timer);
      resolve(out);
      return;
    }
    ws.onopen = () => {
      out.opened = true;
      ws.send(JSON.stringify({ action: 'subscribe', symbols }));
    };
    ws.onmessage = (e) => {
      out.messages.push(String(e.data).slice(0, 240));
      if (out.messages.length >= 6) { clearTimeout(timer); done(); }
    };
    ws.onerror = (e) => { out.error = e.message || 'connection error'; };
    ws.onclose = (e) => { out.close = `${e.code}${e.reason ? ' ' + e.reason : ''}`; clearTimeout(timer); resolve(out); };
  });
}

const upstream = (feed) => `wss://ws.eodhistoricaldata.com/ws/${feed}?api_token=${encodeURIComponent(TOKEN)}`;
const checks = [
  // EODHD's public demo key: tells "the plan lacks streaming" apart from "the feed is called wrong".
  ['EODHD crypto with the public demo key (BTC-USD)', 'wss://ws.eodhistoricaldata.com/ws/crypto?api_token=demo', 'BTC-USD', 15000],
  ['EODHD crypto (BTC-USD, ETH-USD)', upstream('crypto'), 'BTC-USD,ETH-USD', 25000],
  ['EODHD US trades (AAPL, MSFT, SPY)', upstream('us'), 'AAPL,MSFT,SPY', 10000],
  ['EODHD US quotes (AAPL)', upstream('us-quote'), 'AAPL', 10000],
  ['EODHD forex (EURUSD)', upstream('forex'), 'EURUSD', 10000],
];
if (RELAY) {
  checks.push(['Relay crypto (BTC-USD)', `${RELAY}/ws/crypto?key=${encodeURIComponent(ACCESS)}`, 'BTC-USD', 25000]);
  checks.push(['Relay with a wrong key (should be refused)', `${RELAY}/ws/crypto?key=wrong`, 'BTC-USD', 8000]);
}

let streamed = false;
for (const [label, url, symbols, wait] of checks) {
  const r = await probe(label, url, symbols, wait);
  console.log(`\n== ${label}`);
  console.log(`   connected: ${r.opened ? 'yes' : 'no'}${r.close ? `, closed ${r.close}` : ''}${r.error ? `, error: ${r.error}` : ''}`);
  for (const m of r.messages) console.log('   ' + redact(m));
  if (r.opened && r.messages.length && label.startsWith('EODHD crypto')) {
    streamed = r.messages.some((m) => /"p"|"a"|"b"/.test(m));
  }
}
console.log(`\nLive crypto prices streamed: ${streamed ? 'yes' : 'no'}`);
