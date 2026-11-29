// Holds the live feed open through the relay from two pages at once for two minutes, and reports how long each
// lasted, its message rate and why it closed. Never prints keys.
const env = process.env;
const RELAY = (env.RELAY_URL || '').replace(/^http/, 'ws');
const SYMBOL = env.SOAK_SYMBOL || 'COINBASE:BTC-USD';
const MS = Number(env.SOAK_MS || 120000);

function soak(label, url, symbols) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const r = { label, msgs: 0, trades: 0, status: [], close: 'still open at the end', lasted: 0 };
    const ws = new WebSocket(url);
    const end = () => { r.lasted = Math.round((Date.now() - t0) / 1000); resolve(r); };
    const timer = setTimeout(() => { try { ws.close(); } catch {} end(); }, MS);
    ws.onopen = () => { for (const symbol of symbols) ws.send(JSON.stringify({ type: 'subscribe', symbol })); };
    ws.onmessage = (e) => {
      const s = String(e.data);
      r.msgs++;
      if (s.includes('"type":"trade"')) r.trades += (s.match(/"p":/g) || []).length;
      else if (r.status.length < 5) r.status.push(s.slice(0, 120));
    };
    ws.onclose = (e) => { clearTimeout(timer); r.close = `closed ${e.code}${e.reason ? ' ' + e.reason : ''}`; end(); };
  });
}
if (!RELAY) { console.log('No relay address.'); process.exit(0); }
const url = `${RELAY}/live?key=${encodeURIComponent(env.CHARTS_ACCESS_KEY || '')}`;
const runs = await Promise.all([
  soak('Page 1', url, [SYMBOL]),
  new Promise((res) => setTimeout(res, 5000)).then(() => soak('Page 2 (opened 5 s later)', url, [SYMBOL, 'COINBASE:ETH-USD'])),
]);
for (const r of runs) {
  console.log(`== ${r.label}: lasted ${r.lasted}s, ${r.close}; ${r.msgs} messages, ${r.trades} trades (${(r.trades / Math.max(1, r.lasted)).toFixed(1)}/s); status: ${JSON.stringify(r.status)}`);
}
