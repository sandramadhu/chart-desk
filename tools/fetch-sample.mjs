// Download the sample data the app falls back to (charts/sample/, git-ignored).
// EODHD's public "demo" key covers these symbols; pass your own key to choose others:
//   node charts/tools/fetch-sample.mjs             (demo key)
//   EODHD_API_TOKEN=your-key node charts/tools/fetch-sample.mjs
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const TOKEN = process.env.EODHD_API_TOKEN || 'demo';
const OUT = fileURLToPath(new URL('../sample/', import.meta.url));
const SYMBOLS = [
  { code: 'AAPL.US', name: 'Apple Inc', exchange: 'NASDAQ', type: 'Common Stock', currency: 'USD' },
  { code: 'MSFT.US', name: 'Microsoft Corporation', exchange: 'NASDAQ', type: 'Common Stock', currency: 'USD' },
  { code: 'AMZN.US', name: 'Amazon.com Inc', exchange: 'NASDAQ', type: 'Common Stock', currency: 'USD' },
  { code: 'TSLA.US', name: 'Tesla Inc', exchange: 'NASDAQ', type: 'Common Stock', currency: 'USD' },
  { code: 'MCD.US', name: "McDonald's Corporation", exchange: 'NYSE', type: 'Common Stock', currency: 'USD' },
  { code: 'VTI.US', name: 'Vanguard Total Stock Market ETF', exchange: 'NYSE Arca', type: 'ETF', currency: 'USD' },
  { code: 'EURUSD.FOREX', name: 'Euro / US Dollar', exchange: 'FOREX', type: 'Currency', currency: 'USD' },
  { code: 'BTC-USD.CC', name: 'Bitcoin / US Dollar', exchange: 'CC', type: 'Crypto', currency: 'USD' },
];
const LISTS = [
  { id: 'stocks', name: 'US stocks', codes: ['AAPL.US', 'MSFT.US', 'AMZN.US', 'TSLA.US', 'MCD.US', 'VTI.US'] },
  { id: 'macro', name: 'Macro & crypto', codes: ['VTI.US', 'EURUSD.FOREX', 'BTC-USD.CC'] },
];

async function get(path, params) {
  const url = new URL('https://eodhd.com' + path);
  for (const [k, v] of Object.entries({ ...params, api_token: TOKEN, fmt: 'json' })) url.searchParams.set(k, v);
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${path}: EODHD answered ${r.status}`);
  return r.json();
}
const r4 = (v) => Math.round(v * 1e6) / 1e6;

await mkdir(OUT, { recursive: true });
const now = Math.floor(Date.now() / 1000);
let asOf = '';
for (const s of SYMBOLS) {
  const d = await get(`/api/eod/${s.code}`, { period: 'd', from: '2006-01-01' });
  const daily = d.filter((r) => r.open != null).map((r) => [Date.parse(r.date + 'T00:00:00Z') / 1000, r4(r.open), r4(r.high), r4(r.low), r4(r.close), r.volume || 0, r4(r.adjusted_close)]);
  if (daily.length && d[d.length - 1].date > asOf) asOf = d[d.length - 1].date;
  await writeFile(`${OUT}${s.code}_d.json`, JSON.stringify(daily));
  for (const [res, days] of [['1h', 730], ['5m', 40]]) {
    const rows = await get(`/api/intraday/${s.code}`, { interval: res, from: now - days * 86400 });
    const bars = rows.filter((r) => r.open != null).map((r) => [r.timestamp, r4(r.open), r4(r.high), r4(r.low), r4(r.close), r.volume || 0]);
    await writeFile(`${OUT}${s.code}_${res}.json`, JSON.stringify(bars));
  }
  console.log(`${s.code}: ${daily.length} daily bars`);
}
await writeFile(`${OUT}manifest.json`, JSON.stringify({ asOf, source: 'EODHD', symbols: SYMBOLS, lists: LISTS }, null, 2));
console.log(`Sample data to ${asOf} written to ${OUT}`);
