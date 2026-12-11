// Free sources for US Treasury yields (5, 10, 30 years). Values and times only.
const pt = (ms) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const UA = { 'User-Agent': 'Mozilla/5.0 (chart-desk probe)' };
async function get(name, url, fn, headers = UA) {
  try {
    const r = await fetch(url, { headers });
    const t = await r.text();
    console.log(`${name}: HTTP ${r.status}`);
    if (r.ok) fn(t); else console.log('  ' + t.slice(0, 120).replace(/\s+/g, ' '));
  } catch (e) { console.log(name, 'failed', e.message); }
}
await get('Treasury par yield curve CSV', 'https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/2026/all?type=daily_treasury_yield_curve&field_tdr_date_value=2026&page&_format=csv', (t) => {
  const lines = t.trim().split('\n'); console.log('  ' + lines[0].slice(0, 160)); console.log('  ' + lines[1]); console.log('  rows', lines.length - 1);
});
for (const id of ['DGS5', 'DGS10', 'DGS30']) await get(`FRED ${id}`, `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}`, (t) => { const l = t.trim().split('\n'); console.log(`  ${l.length - 1} rows, first ${l[1]}, last ${l.at(-1)}`); });
for (const s of ['^FVX', '^TNX', '^TYX']) await get(`Yahoo ${s}`, `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(s)}?interval=15m&range=1d`, (t) => {
  const m = JSON.parse(t).chart.result[0].meta; console.log(`  price ${m.regularMarketPrice} prev ${m.chartPreviousClose ?? m.previousClose} at ${pt(m.regularMarketTime * 1000)}`);
});
await get('Yahoo ^TNX daily history', 'https://query1.finance.yahoo.com/v8/finance/chart/%5ETNX?interval=1d&range=10y', (t) => { const r = JSON.parse(t).chart.result[0]; console.log(`  ${r.timestamp.length} days from ${pt(r.timestamp[0] * 1000)}`); });
await get('CNBC US5Y/US10Y/US30Y', 'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=US5Y%7CUS10Y%7CUS30Y&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json', (t) => {
  for (const q of JSON.parse(t).FormattedQuoteResult.FormattedQuote) console.log(`  ${q.symbol} ${q.last} chg ${q.change} (${q.change_pct}) at ${q.last_time}`);
});
