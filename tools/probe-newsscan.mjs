// The news filter across the S&P 500: per stock, the stories Alpaca has (30 days) and what the filter keeps.
// Prints counts, the stocks with none, and samples per type for review. Headlines only, never keys.
import fs from 'node:fs';
import { classify, SIBLINGS } from '../js/news.js';
const names = JSON.parse(fs.readFileSync(new URL('./sp500-names.json', import.meta.url)));
const h = { 'APCA-API-KEY-ID': process.env.ALPACA_KEY_ID, 'APCA-API-SECRET-KEY': process.env.ALPACA_SECRET_KEY };
const start = new Date(Date.now() - 30 * 864e5).toISOString();
const res = [];
const byKind = {};
const dropped = [];
for (const [t0, name] of names) {
  const t = t0.replace(/-/g, '.');
  const syms = [t, ...(SIBLINGS[t] || [])].join(',');
  let items = [];
  for (let k = 0; k < 3; k++) {
    const r = await fetch(`https://data.alpaca.markets/v1beta1/news?symbols=${syms}&start=${start}&limit=50&sort=desc`, { headers: h });
    if (r.status === 429) { await new Promise((ok) => setTimeout(ok, 3000)); continue; }
    items = r.ok ? (await r.json()).news || [] : [];
    break;
  }
  let kept = 0;
  for (const n of items) {
    const c = classify(n, t, name);
    if (c) { kept++; (byKind[c.kind] ||= []).push(`${t}: ${n.headline}`); }
    else if (n.symbols.length <= 3) dropped.push(`${t} (${name}): ${n.headline}`);
  }
  res.push([t, items.length, kept]);
  await new Promise((ok) => setTimeout(ok, 320)); // under 200 a minute
}
const none = res.filter((r) => r[1] === 0).map((r) => r[0]);
const allDropped = res.filter((r) => r[1] > 0 && r[2] === 0).map((r) => `${r[0]}(${r[1]})`);
const lowKeep = res.filter((r) => r[1] >= 5 && r[2] / r[1] < 0.5).map((r) => `${r[0]} ${r[2]}/${r[1]}`);
console.log(`SCAN ${res.length} stocks; stories: median ${res.map((r) => r[1]).sort((a, b) => a - b)[res.length >> 1]}; none at Alpaca: ${none.length}; all dropped by the filter: ${allDropped.length}; under half kept: ${lowKeep.length}`);
console.log(`NONE ${none.join(' ')}`);
console.log(`ALLDROP ${allDropped.join(' ')}`);
console.log(`LOWKEEP ${lowKeep.join(', ')}`);
for (const [k, v] of Object.entries(byKind)) {
  console.log(`KIND ${k} ${v.length}`);
  for (const x of v.filter((_, i) => i % Math.max(1, Math.floor(v.length / 25)) === 0).slice(0, 25)) console.log(`  ${k}| ${x.slice(0, 120)}`);
}
console.log(`DROPPED ${dropped.length}`);
for (const x of dropped.filter((_, i) => i % Math.max(1, Math.floor(dropped.length / 60)) === 0).slice(0, 60)) console.log(`  drop| ${x.slice(0, 130)}`);
