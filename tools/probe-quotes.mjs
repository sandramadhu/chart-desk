// Quotes for a few stocks, straight from EODHD and through the relay. Prints prices and times only, never keys.
const key = process.env.EODHD_API_KEY;
const relay = process.env.RELAY_URL;
const access = process.env.CHARTS_ACCESS_KEY || '';
const codes = ['AMAT.US', 'CVX.US', 'LRCX.US', 'STX.US', 'VRT.US', 'XOM.US', 'ANET.US', 'AVGO.US', 'DIS.US'];
const show = (src, rows) => {
  for (const q of [].concat(rows)) console.log(`${src.padEnd(6)} ${String(q.code).padEnd(8)} close ${q.close} prev ${q.previousClose} chg ${q.change} (${q.change_p}%) at ${new Date(q.timestamp * 1000).toISOString()}`);
};
const qs = `s=${codes.slice(1).join(',')}&fmt=json`;
const e = await fetch(`https://eodhd.com/api/real-time/${codes[0]}?api_token=${key}&${qs}`);
show('EODHD', await e.json());
if (relay) {
  const r = await fetch(`${relay}/api/real-time/${codes[0]}?${qs}&key=${encodeURIComponent(access)}`, { headers: { 'X-Access-Key': access } });
  show('relay', await r.json());
}
