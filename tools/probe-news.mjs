// Alpaca news for a few stocks, through the draft relevance filter. Headlines, kinds and counts only.
import { classify, dedupe } from '../js/news.js';
const h = { 'APCA-API-KEY-ID': process.env.ALPACA_KEY_ID, 'APCA-API-SECRET-KEY': process.env.ALPACA_SECRET_KEY };
const names = { MRVL: 'Marvell', NVDA: 'NVIDIA', GOOGL: 'Alphabet', AVGO: 'Broadcom', OKTA: 'Okta', SNAP: 'Snap', AMAT: 'Applied Materials', XOM: 'Exxon', DIS: 'Disney', ANET: 'Arista' };
const t = (s) => new Date(s).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const r = await fetch(`https://data.alpaca.markets/v1beta1/news?symbols=${Object.keys(names).join(',')}&limit=50&sort=desc&include_content=false`, { headers: h });
const j = await r.json();
let all = j.news || [];
let page = j.next_page_token;
for (let k = 0; k < 3 && page; k++) { const x = await (await fetch(`https://data.alpaca.markets/v1beta1/news?symbols=${Object.keys(names).join(',')}&limit=50&sort=desc&page_token=${page}`, { headers: h })).json(); all = all.concat(x.news || []); page = x.next_page_token; }
console.log(`${all.length} stories, ${t(all.at(-1).created_at)} to ${t(all[0].created_at)} PT; sources: ${[...new Set(all.map((n) => n.source))].join(', ')}`);
let kept = 0;
const rows = [];
for (const n of all) {
  const s = (n.symbols || []).find((x) => names[x]);
  const c = s ? classify(n, s, names[s]) : null;
  rows.push({ n, s, c });
}
const keep = dedupe(rows.filter((x) => x.c).map((x) => ({ ...x, headline: x.n.headline, created_at: x.n.created_at, sym: x.s })));
for (const x of rows) {
  const k = keep.includes(keep.find((y) => y.n === x.n));
  if (k) kept++;
  console.log(`${k ? 'KEEP' : 'drop'} ${x.c ? (x.c.label || 'other').padEnd(10) : '-'.padEnd(10)} ${t(x.n.created_at)} [${(x.n.symbols || []).length} sym] ${x.s || '?'}: ${x.n.headline.slice(0, 100)}${k && x.n.summary ? `\n      » ${x.n.summary.slice(0, 160)}` : ''}`);
}
console.log(`kept ${kept} of ${all.length}`);
