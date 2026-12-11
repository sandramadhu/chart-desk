// The live relay's Treasury yields, as the app asks them. Values and times only, never keys.
const pt = (s) => new Date(s * 1000).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
const H = { 'X-Access-Key': process.env.CHARTS_ACCESS_KEY || '' };
const R = process.env.RELAY_URL;
let r = await fetch(`${R}/api/real-time/US05Y.GBOND?s=US10Y.GBOND,US30Y.GBOND&fmt=json`, { headers: H });
console.log(`relay real-time: HTTP ${r.status}`);
for (const q of await r.json()) console.log(`  ${q.code} ${q.close} chg ${q.change} (${q.change_p}%) prev ${q.previousClose} open ${q.open} at ${pt(q.timestamp)}${q.open === q.close ? ' (Yahoo?)' : ' (CNBC)'}`);
for (const c of ['US05Y', 'US10Y', 'US30Y']) {
  r = await fetch(`${R}/api/eod/${c}.GBOND?period=d&from=2020-01-01&fmt=json`, { headers: H });
  const j = await r.json();
  console.log(`relay eod ${c}: HTTP ${r.status}`, Array.isArray(j) ? `${j.length} days, ${j[0]?.date} to ${j.at(-1)?.date} (last close ${j.at(-1)?.close}, ${j.at(-1)?.high === j.at(-1)?.low ? 'FRED' : 'Yahoo'})` : JSON.stringify(j));
}
