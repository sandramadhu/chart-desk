// Why a stock's news comes back empty: the relay's stories for it, and what the filter does with each.
import { classify } from '../js/news.js';
const relay = process.env.RELAY_URL;
const key = process.env.CHARTS_ACCESS_KEY || '';
for (const [sym, name] of [['GOOG', 'Alphabet Inc. (Class C)'], ['BRK.B', 'Berkshire Hathaway'], ['META', 'Meta Platforms'], ['FOXA', 'Fox Corp']]) {
  const r = await fetch(`${relay}/news?symbols=${sym}&days=60&key=${encodeURIComponent(key)}`, { headers: { 'X-Access-Key': key } });
  const j = r.ok ? await r.json() : await r.text();
  console.log(`${sym}: HTTP ${r.status}, ${Array.isArray(j) ? j.length + ' stories' : j}`);
  if (!Array.isArray(j)) continue;
  const why = {};
  for (const n of j) {
    const c = classify({ headline: n.h, symbols: n.sy }, sym, name);
    const k = c ? 'kept' : n.sy.length > 3 ? 'many symbols' : 'other';
    why[k] = (why[k] || 0) + 1;
  }
  console.log('  ', JSON.stringify(why));
  for (const n of j.slice(0, 12)) console.log(`   [${n.sy.length}] ${n.h.slice(0, 100)}`);
}
