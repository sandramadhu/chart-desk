// One-off probes of public market data (never prints keys): SNDK's quote and history, and what pre/post-market
// data the EODHD and Finnhub plans return. Run by .github/workflows/probe.yml.
const { EODHD_API_KEY: E, FINNHUB_API_KEY: F } = process.env;
const get = async (label, url) => {
  try {
    const r = await fetch(url);
    const t = await r.text();
    let j; try { j = JSON.parse(t); } catch { j = t.slice(0, 300); }
    return { label, status: r.status, j };
  } catch (e) { return { label, error: e.message }; }
};
const show = (x, f = (j) => j) => console.log(`\n== ${x.label}: ${x.status ?? x.error}\n${JSON.stringify(f(x.j), null, 0)?.slice(0, 1500)}`);
const from = new Date(Date.now() - 400 * 86400e3).toISOString().slice(0, 10);
// show(await get('EODHD real-time SNDK', `https://eodhd.com/api/real-time/SNDK.US?fmt=json&api_token=${E}`));
show(await get('EODHD eod SNDK (last 6, and close/adjusted ratio jumps)', `https://eodhd.com/api/eod/SNDK.US?from=${from}&fmt=json&api_token=${E}`), (j) => {
  if (!Array.isArray(j)) return j;
  const jumps = [];
  for (let i = 1; i < j.length; i++) {
    const a = j[i - 1].adjusted_close / j[i - 1].close; const b = j[i].adjusted_close / j[i].close;
    if (Math.abs(b / a - 1) > 0.05) jumps.push({ date: j[i].date, prevRatio: +a.toFixed(4), ratio: +b.toFixed(4), close: j[i].close, prevClose: j[i - 1].close });
  }
  return { n: j.length, first: j[0], last6: j.slice(-6).map((r) => [r.date, r.close, r.adjusted_close, r.volume]), jumps };
});
show(await get('EODHD splits SNDK', `https://eodhd.com/api/splits/SNDK.US?fmt=json&api_token=${E}`));
// pre/post market
show(await get('EODHD us-quote-delayed (extended quote) AAPL,SNDK', `https://eodhd.com/api/us-quote-delayed?s=AAPL.US,SNDK.US&fmt=json&api_token=${E}`));
const t1 = Math.floor(Date.now() / 1000); const t0 = t1 - 4 * 86400;
for (const [label, q] of [['5m, from 45 days back (as the app asks)', `interval=5m&from=${t1 - 45 * 86400}`], ['1h, from 30 days back', `interval=1h&from=${t1 - 30 * 86400}`]])
show(await get(`EODHD intraday AAPL ${label}: bars outside 9:30-16:00 ET?`, `https://eodhd.com/api/intraday/AAPL.US?${q}&fmt=json&api_token=${E}`), (j) => {
  if (!Array.isArray(j)) return j;
  const et = (ts) => new Date(ts * 1000).toLocaleString('en-US', { timeZone: 'America/New_York', hour12: false, weekday: 'short', hour: '2-digit', minute: '2-digit' });
  const mins = (ts) => { const p = new Date(ts * 1000).toLocaleString('en-US', { timeZone: 'America/New_York', hour12: false, hour: '2-digit', minute: '2-digit' }).split(':'); return +p[0] * 60 + +p[1]; };
  const outside = j.filter((r) => mins(r.timestamp) < 570 || mins(r.timestamp) >= 960);
  return { bars: j.length, outside: outside.length, firstOutside: outside.slice(0, 3).map((r) => [et(r.timestamp), r.close, r.volume]), lastOutside: outside.slice(-3).map((r) => [et(r.timestamp), r.close, r.volume]) };
});
show(await get('Finnhub quote AAPL', `https://finnhub.io/api/v1/quote?symbol=AAPL&token=${F}`));
show(await get('Finnhub quote SNDK', `https://finnhub.io/api/v1/quote?symbol=SNDK&token=${F}`));
