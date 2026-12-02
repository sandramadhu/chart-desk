// The relay's /news, live: counts and the first headlines only.
const relay = process.env.RELAY_URL;
const key = process.env.CHARTS_ACCESS_KEY || '';
for (const [syms, days] of [['MRVL', 60], ['MRVL,NVDA,AAPL,GOOGL,AVGO,OKTA,SNAP,AMAT,XOM,DIS', 7]]) {
  const t = Date.now();
  const r = await fetch(`${relay}/news?symbols=${syms}&days=${days}&key=${encodeURIComponent(key)}`, { headers: { 'X-Access-Key': key } });
  const j = r.ok ? await r.json() : await r.text();
  console.log(`relay /news ${syms.split(',').length} stocks, ${days} days: HTTP ${r.status}, ${Array.isArray(j) ? j.length + ' stories' : j}, ${Date.now() - t} ms`);
  if (Array.isArray(j)) for (const n of j.slice(0, 3)) console.log(`  ${new Date(n.t * 1000).toISOString().slice(0, 16)} [${n.sy.join(',')}] ${n.h.slice(0, 90)}`);
}
