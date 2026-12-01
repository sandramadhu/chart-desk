// The 15-minute chart's newest bars from the relay: SIP's, then IEX's (flag 1). Prints prices and ET times only.
const relay = process.env.RELAY_URL;
const key = process.env.CHARTS_ACCESS_KEY || '';
const et = (t) => new Date(t * 1000).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: '2-digit' });
for (const s of ['MRVL', 'SPY', 'NVDA']) {
  const r = await fetch(`${relay}/bars?symbol=${s}&key=${encodeURIComponent(key)}`, { headers: { 'X-Access-Key': key } });
  if (!r.ok) { console.log(s, r.status, (await r.text()).slice(0, 120)); continue; }
  const rows = await r.json();
  console.log(`${s}: ${rows.length} bars, now ${et(Date.now() / 1000)} ET`);
  for (const b of rows.slice(-5)) console.log(`  ${et(b[0])}  O ${b[1]}  H ${b[2]}  L ${b[3]}  C ${b[4]}  V ${b[5]}${b[6] ? '  (IEX)' : ''}`);
}
