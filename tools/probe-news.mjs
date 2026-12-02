// Company news sources: Alpaca's news (many symbols per call) and Finnhub's company news. Headlines and counts only.
const h = { 'APCA-API-KEY-ID': process.env.ALPACA_KEY_ID, 'APCA-API-SECRET-KEY': process.env.ALPACA_SECRET_KEY };
const et = (s) => new Date(s).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const r = await fetch('https://data.alpaca.markets/v1beta1/news?symbols=MRVL,OKTA,AAPL,NVDA,SNAP,AVGO&limit=50&sort=desc', { headers: h });
console.log(`Alpaca news: HTTP ${r.status}, limit headers: ${r.headers.get('x-ratelimit-limit')} a minute`);
if (r.ok) {
  const j = await r.json();
  const by = {};
  for (const n of j.news || []) for (const s of n.symbols || []) by[s] = (by[s] || 0) + 1;
  console.log(`  ${j.news?.length} items, by symbol ${JSON.stringify(by)}, sources ${[...new Set((j.news || []).map((n) => n.source))].join(', ')}, oldest ${et(j.news?.at(-1)?.created_at)}`);
  for (const n of (j.news || []).slice(0, 8)) console.log(`  ${et(n.created_at)} PT [${n.symbols.slice(0, 4).join(',')}] ${n.headline.slice(0, 110)} (${n.source}${n.summary ? ', summary' : ''}${n.images?.length ? ', image' : ''})`);
}
const f = await fetch(`https://finnhub.io/api/v1/company-news?symbol=MRVL&from=${new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}&token=${process.env.FINNHUB_API_KEY}`);
const fj = f.ok ? await f.json() : [];
console.log(`Finnhub company news (MRVL, 7 days): HTTP ${f.status}, ${fj.length} items, sources ${[...new Set(fj.map((n) => n.source))].join(', ')}`);
for (const n of fj.slice(0, 5)) console.log(`  ${et(n.datetime * 1000)} PT ${n.headline.slice(0, 110)} (${n.source})`);
