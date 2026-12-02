// The relay's usage meter, summed: EODHD calls by reason and endpoint, made vs answered from the cache. Counts only.
const relay = process.env.RELAY_URL;
const key = process.env.CHARTS_ACCESS_KEY || '';
const r = await fetch(`${relay}/usage?days=3&key=${encodeURIComponent(key)}`, { headers: { 'X-Access-Key': key } });
const j = await r.json();
console.log('EODHD account today:', JSON.stringify(j.eodhd));
const rows = Array.isArray(j.days) ? j.days : Object.entries(j.days || {}).flatMap(([d, v]) => (Array.isArray(v) ? v : Object.entries(v).map(([k, n]) => [d + '|' + k, n])));
console.log('shape:', JSON.stringify(rows.slice(0, 2)));
const by = {};
for (const row of rows) {
  const [k, n] = Array.isArray(row) ? row : [row.key, row.n];
  const parts = String(k).split('|'); // hour|device|why|endpoint|cache-or-eodhd
  const day = parts[0].slice(0, 10);
  const g = `${day} ${parts[2] || '-'} ${parts[3]} ${parts[4]}`;
  by[g] = (by[g] || 0) + Number(n || 0);
}
for (const [g, n] of Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 60)) console.log(`USAGE ${g.padEnd(48)} ${n}`);
