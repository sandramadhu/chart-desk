// The relay's /snap, live: real-time IEX prices beside EODHD's delayed quote. Prices and times only.
const relay = process.env.RELAY_URL;
const key = process.env.CHARTS_ACCESS_KEY || '';
const r = await fetch(`${relay}/snap?symbols=SNAP,META,GOOGL,TSLA,SPY,BRK-B&key=${encodeURIComponent(key)}`, { headers: { 'X-Access-Key': key } });
const j = await r.json();
const et = (t) => new Date(t * 1000).toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', second: '2-digit' });
console.log(`relay /snap: HTTP ${r.status}`);
for (const [s, x] of Object.entries(j)) console.log(`  SNAP ${s.padEnd(6)} ${x.p} at ${et(x.t)} ET, prev close ${x.pc}, change ${((x.p / x.pc - 1) * 100).toFixed(2)}%`);
