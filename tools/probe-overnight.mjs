// Which of the app's sources carry the overnight session (9 pm to 4 am ET)? Prices and times only, never keys.
const syms = ['SPY', 'NVDA', 'AAPL', 'TSLA'];
const et = (ms) => (ms ? new Date(ms).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '—');
console.log(`now ${et(Date.now())} ET`);

// EODHD: the extended-hours quote the relay's /ext uses
try {
  const r = await fetch(`https://eodhd.com/api/us-quote-delayed?s=${syms.map((s) => s + '.US').join(',')}&fmt=json&api_token=${process.env.EODHD_API_KEY}`);
  const d = (await r.json())?.data || {};
  console.log(`EODHD us-quote-delayed: HTTP ${r.status}`);
  for (const [c, q] of Object.entries(d)) {
    console.log(`  ${c.padEnd(8)} last ${q.lastTradePrice} at ${et(q.lastTradeTime * 1000)} | eth ${q.ethPrice} at ${et(q.ethTime * 1000)} vol ${q.ethVolume} | prevClose ${q.previousClosePrice}`);
  }
} catch (e) { console.log('EODHD failed', e.message); }

// Alpaca: IEX (the app's feed), and the overnight (BOATS) feed if the plan has it
for (const feed of ['iex', 'overnight', 'sip']) {
  try {
    const r = await fetch(`https://data.alpaca.markets/v2/stocks/snapshots?symbols=${syms.join(',')}&feed=${feed}`, {
      headers: { 'APCA-API-KEY-ID': process.env.ALPACA_KEY_ID, 'APCA-API-SECRET-KEY': process.env.ALPACA_SECRET_KEY },
    });
    const txt = await r.text();
    console.log(`Alpaca snapshots feed=${feed}: HTTP ${r.status}`);
    if (!r.ok) { console.log('  ' + txt.slice(0, 120)); continue; }
    for (const [s, x] of Object.entries(JSON.parse(txt))) console.log(`  ${s.padEnd(6)} trade ${x?.latestTrade?.p} at ${et(Date.parse(x?.latestTrade?.t))} | quote ${x?.latestQuote?.bp}/${x?.latestQuote?.ap} at ${et(Date.parse(x?.latestQuote?.t))}`);
  } catch (e) { console.log(`Alpaca ${feed} failed`, e.message); }
}

// Finnhub: the live trades the app streams; 40 seconds of them
try {
  const seen = {};
  const ws = new WebSocket(`wss://ws.finnhub.io?token=${process.env.FINNHUB_API_KEY}`);
  ws.onopen = () => { for (const s of syms) ws.send(JSON.stringify({ type: 'subscribe', symbol: s })); };
  ws.onmessage = (m) => {
    const j = JSON.parse(m.data);
    if (j.type !== 'trade') return;
    for (const t of j.data) { const o = (seen[t.s] ||= { n: 0 }); o.n++; o.p = t.p; o.t = t.t; }
  };
  await new Promise((ok) => setTimeout(ok, 40000));
  ws.close();
  console.log('Finnhub trades in 40 s:');
  for (const s of syms) console.log(`  ${s.padEnd(6)} ${seen[s] ? `${seen[s].n} trades, last ${seen[s].p} at ${et(seen[s].t)}` : 'none'}`);
} catch (e) { console.log('Finnhub failed', e.message); }

// Alpaca 15-minute bars: do any feeds carry night bars (20:00 to 04:00 ET)? Counts and times only.
for (const feed of ['sip', 'iex', 'overnight']) {
  try {
    const u = `https://data.alpaca.markets/v2/stocks/bars?symbols=SPY,NVDA&timeframe=15Min&start=${new Date(Date.now() - 4 * 86400e3).toISOString()}&feed=${feed}&limit=10000`;
    const r = await fetch(u, { headers: { 'APCA-API-KEY-ID': process.env.ALPACA_KEY_ID, 'APCA-API-SECRET-KEY': process.env.ALPACA_SECRET_KEY } });
    const txt = await r.text();
    console.log(`Alpaca 15Min bars feed=${feed}: HTTP ${r.status}`);
    if (!r.ok) { console.log('  ' + txt.slice(0, 120)); continue; }
    for (const [s, bars] of Object.entries(JSON.parse(txt).bars || {})) {
      const hr = (b) => Number(new Date(Date.parse(b.t)).toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }));
      const night = bars.filter((b) => hr(b) >= 20 || hr(b) < 4);
      const late = bars.filter((b) => (hr(b) >= 17 && hr(b) < 20) || (hr(b) >= 4 && hr(b) < 8));
      console.log(`  ${s.padEnd(6)} ${bars.length} bars, last at ${et(Date.parse(bars.at(-1)?.t))} | night bars ${night.length}${night.length ? `, last ${et(Date.parse(night.at(-1).t))} c ${night.at(-1).c} v ${night.at(-1).v}` : ''} | 5-8pm/4-8am bars ${late.length}`);
    }
  } catch (e) { console.log(`Alpaca bars ${feed} failed`, e.message); }
}

// Alpaca SIP 1-minute bars, 16 to 45 minutes back (the free plan's delay): a 15-minute-late price for 5-8 pm and 4-8 am?
try {
  const u = `https://data.alpaca.markets/v2/stocks/bars?symbols=${syms.join(',')}&timeframe=1Min&start=${new Date(Date.now() - 45 * 60e3).toISOString()}&end=${new Date(Date.now() - 16 * 60e3).toISOString()}&feed=sip&limit=10000`;
  const r = await fetch(u, { headers: { 'APCA-API-KEY-ID': process.env.ALPACA_KEY_ID, 'APCA-API-SECRET-KEY': process.env.ALPACA_SECRET_KEY } });
  const txt = await r.text();
  console.log(`Alpaca 1Min SIP bars, 16-45 min back: HTTP ${r.status}`);
  if (!r.ok) console.log('  ' + txt.slice(0, 120));
  else for (const s of syms) { const bars = JSON.parse(txt).bars?.[s] || []; console.log(`  ${s.padEnd(6)} ${bars.length} bars${bars.length ? `, last ${et(Date.parse(bars.at(-1).t))} c ${bars.at(-1).c}` : ''}`); }
} catch (e) { console.log('Alpaca 1Min SIP failed', e.message); }

// The live relay: /late (15-minute-late SIP minute) and /snap?feed=overnight, as the app asks them. Prices and times only.
if (process.env.RELAY_URL) {
  for (const path of [`/late?symbols=${syms.join(',')}`, `/snap?symbols=${syms.join(',')}&feed=overnight`]) {
    try {
      const r = await fetch(process.env.RELAY_URL + path, { headers: { 'X-Access-Key': process.env.CHARTS_ACCESS_KEY || '' } });
      const j = await r.json().catch(() => ({}));
      console.log(`relay ${path.split('?')[0]}${path.includes('overnight') ? ' (overnight)' : ''}: HTTP ${r.status}`);
      for (const [s, x] of Object.entries(j || {})) if (x?.p) console.log(`  ${s.padEnd(6)} ${x.p} at ${et(x.t * 1000)}`);
    } catch (e) { console.log('relay failed', e.message); }
  }
}
