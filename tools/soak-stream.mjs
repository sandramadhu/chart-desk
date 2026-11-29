// Holds one crypto symbol open on the live feed for a few minutes, directly and through the relay,
// and reports how long each lasted, the message rate and why it closed. Never prints keys.
const env = process.env;
const RELAY = (env.RELAY_URL || '').replace(/^http/, 'ws');
const SYMBOL = env.SOAK_SYMBOL || 'COINBASE:BTC-USD';
const MS = Number(env.SOAK_MS || 120000);

function soak(label, url) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const r = { label, msgs: 0, trades: 0, bytes: 0, maxPerSec: 0, close: 'still open at the end', lasted: 0 };
    let sec = Math.floor(t0 / 1000), inSec = 0;
    const ws = new WebSocket(url);
    const end = () => { r.lasted = Math.round((Date.now() - t0) / 1000); resolve(r); };
    const timer = setTimeout(() => { try { ws.close(); } catch {} end(); }, MS);
    ws.onopen = () => ws.send(JSON.stringify({ type: 'subscribe', symbol: SYMBOL }));
    ws.onmessage = (e) => {
      const s = String(e.data);
      r.msgs++; r.bytes += s.length;
      if (s.includes('"type":"trade"')) {
        r.trades += (s.match(/"p":/g) || []).length;
        const now = Math.floor(Date.now() / 1000);
        if (now === sec) inSec++; else { r.maxPerSec = Math.max(r.maxPerSec, inSec); sec = now; inSec = 1; }
      }
    };
    ws.onclose = (e) => { clearTimeout(timer); r.close = `closed ${e.code}${e.reason ? ' ' + e.reason : ''}`; end(); };
  });
}

// one at a time: Finnhub's free plan allows one live connection per key
const runs = [];
if (env.FINNHUB_API_KEY) runs.push(['Finnhub direct', `wss://ws.finnhub.io/?token=${encodeURIComponent(env.FINNHUB_API_KEY)}`]);
if (RELAY) runs.push(['Through the relay', `${RELAY}/live?key=${encodeURIComponent(env.CHARTS_ACCESS_KEY || '')}`]);
for (const [label, url] of runs) {
  const r = await soak(label, url);
  console.log(`== ${r.label} (${SYMBOL}): lasted ${r.lasted}s, ${r.close}; ${r.msgs} messages (${(r.msgs / Math.max(1, r.lasted)).toFixed(1)}/s, busiest second ${r.maxPerSec}), ${r.trades} trades, ${(r.bytes / 1024).toFixed(0)} KB`);
  await new Promise((res) => setTimeout(res, 3000));
}
