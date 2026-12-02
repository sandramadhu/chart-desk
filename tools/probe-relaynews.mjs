// Why a stock's news comes back empty: the relay's stories for it, and what the filter does with each.
import { classify } from '../js/news.js';
const relay = process.env.RELAY_URL;
const key = process.env.CHARTS_ACCESS_KEY || '';
for (const [sym, name] of [['AVGO', 'Broadcom Inc']]) {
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
  for (const n of j.slice(0, 40)) { const c = classify({ headline: n.h, symbols: n.sy }, sym, name); console.log(`   ${c ? (c.label || 'other') : 'DROP'} [${n.sy.join(',')}] ${new Date(n.t * 1000).toISOString().slice(5, 10)} ${n.h.slice(0, 95)}`); }
}
