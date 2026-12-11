// Does the EODHD plan carry US Treasury yields (exchange GBOND)? Values and times only, never keys.
const k = process.env.EODHD_API_KEY;
const pt = (s) => new Date(s * 1000).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
for (const c of ['US5Y.GBOND', 'US05Y.GBOND', 'US10Y.GBOND', 'US30Y.GBOND']) {
  try {
    const r = await fetch(`https://eodhd.com/api/real-time/${c}?fmt=json&api_token=${k}`);
    const j = await r.json().catch(() => null);
    console.log(`real-time ${c}: HTTP ${r.status}`, j && typeof j === 'object' ? `close ${j.close} prev ${j.previousClose} chg ${j.change} at ${pt(j.timestamp)}` : '');
  } catch (e) { console.log(c, 'failed', e.message); }
  try {
    const r = await fetch(`https://eodhd.com/api/eod/${c}?fmt=json&from=2026-11-25&api_token=${k}`);
    const j = await r.json().catch(() => null);
    console.log(`  eod: HTTP ${r.status}`, Array.isArray(j) ? `${j.length} rows, last ${JSON.stringify(j.at(-1))}` : JSON.stringify(j)?.slice(0, 100));
  } catch (e) { console.log('  eod failed', e.message); }
}
try {
  const r = await fetch(`https://eodhd.com/api/eod/US10Y.GBOND?fmt=json&from=1990-01-01&api_token=${k}`);
  const j = await r.json(); console.log('US10Y history from', j[0]?.date, 'rows', j.length);
} catch (e) { console.log('history failed', e.message); }
try {
  const r = await fetch(`https://eodhd.com/api/search/US10Y?fmt=json&api_token=${k}`);
  console.log('search US10Y:', JSON.stringify((await r.json()).slice(0, 6).map((x) => `${x.Code}.${x.Exchange} ${x.Name} [${x.Type}]`)));
} catch (e) { console.log('search failed', e.message); }
