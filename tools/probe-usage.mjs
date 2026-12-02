// The relay's usage meter, summed: EODHD calls by reason and endpoint, made vs answered from the cache. Counts only.
const relay = process.env.RELAY_URL;
const key = process.env.CHARTS_ACCESS_KEY || '';
const r = await fetch(`${relay}/usage?days=3&key=${encodeURIComponent(key)}`, { headers: { 'X-Access-Key': key } });
const j = await r.json();
console.log('EODHD account today:', JSON.stringify(j.eodhd));
const rows = Array.isArray(j.days) ? j.days : Object.entries(j.days || {}).flatMap(([d, v]) => (Array.isArray(v) ? v : Object.entries(v).map(([k, n]) => [d + '|' + k, n])));
console.log('shape:', JSON.stringify(rows.slice(0, 2)));
const by = {};
const tot = {};
for (const [k, v] of rows) {
  const [day, , dev, why, ep, src] = String(k).split('|'); // date|hour|device|why|endpoint|cache-or-eodhd; [calls, requests]
  const n = Array.isArray(v) ? Number(v[1]) : Number(v); // [requests, EODHD calls]
  const g = `${day} ${(why || '-').padEnd(9)} ${ep.padEnd(10)} ${src}`;
  by[g] = (by[g] || 0) + n;
  const t = `${day} ${src}`;
  tot[t] = (tot[t] || 0) + n;
}
for (const [g, n] of Object.entries(tot).sort()) console.log(`TOTAL ${g.padEnd(24)} ${n}`);
for (const [g, n] of Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 45)) console.log(`USAGE ${g.padEnd(44)} ${n}`);
