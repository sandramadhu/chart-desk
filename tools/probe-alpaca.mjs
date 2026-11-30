// What Alpaca's free market data gives for 15-minute bars: how far back, whether pre-market and after-hours bars come,
// and how close to now. Prints counts and times only (Eastern), never the keys.
const id = process.env.ALPACA_KEY_ID;
const secret = process.env.ALPACA_SECRET_KEY;
if (!id || !secret) { console.log('No ALPACA_KEY_ID / ALPACA_SECRET_KEY secrets.'); process.exit(0); }
const H = { 'APCA-API-KEY-ID': id, 'APCA-API-SECRET-KEY': secret, Accept: 'application/json' };
const et = (iso) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
const mins = (iso) => { const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(iso)); return +p[0].value * 60 + +p[2].value; };
async function bars(sym, tf, days, feed, endAgoMin) {
  const u = new URL('https://data.alpaca.markets/v2/stocks/bars');
  u.searchParams.set('symbols', sym);
  u.searchParams.set('timeframe', tf);
  u.searchParams.set('start', new Date(Date.now() - days * 86400e3).toISOString());
  if (endAgoMin != null) u.searchParams.set('end', new Date(Date.now() - endAgoMin * 60e3).toISOString());
  u.searchParams.set('feed', feed);
  u.searchParams.set('adjustment', 'split');
  u.searchParams.set('limit', '10000');
  const out = [];
  let token = null;
  do {
    if (token) u.searchParams.set('page_token', token);
    const r = await fetch(u, { headers: H });
    if (!r.ok) return { error: `${r.status} ${(await r.text()).slice(0, 160)}` };
    const j = await r.json();
    out.push(...(j.bars?.[sym] || []));
    token = j.next_page_token;
  } while (token && out.length < 50000);
  return { bars: out };
}
for (const [label, sym, tf, days, feed, end] of [
  ['SIP, 15Min, 7 days, end 16 min ago', 'SPY', '15Min', 7, 'sip', 16],
  ['SIP, 15Min, 7 days, no end', 'SPY', '15Min', 7, 'sip', null],
  ['IEX, 15Min, 2 days, no end', 'SPY', '15Min', 2, 'iex', null],
  ['SIP, 15Min, 60 days', 'AAPL', '15Min', 60, 'sip', 16],
  ['SIP, 1Hour, 730 days', 'AAPL', '1Hour', 730, 'sip', 16],
]) {
  const r = await bars(sym, tf, days, feed, end);
  if (r.error) { console.log(`${label} (${sym}): ${r.error}`); continue; }
  const b = r.bars;
  if (!b.length) { console.log(`${label} (${sym}): no bars`); continue; }
  const pre = b.filter((x) => mins(x.t) < 570).length;
  const post = b.filter((x) => mins(x.t) >= 960).length;
  const last = b[b.length - 1];
  console.log(`${label} (${sym}): ${b.length} bars, ${et(b[0].t)} to ${et(last.t)} ET; pre-market bars ${pre}, after-hours bars ${post}; ` +
    `latest bar ${Math.round((Date.now() - Date.parse(last.t)) / 60e3)} min ago, volume ${last.v}`);
}

// ... and the relay's /bars route, as the page gets it (when the workflow has found the relay)
if (process.env.RELAY_URL && process.env.CHARTS_ACCESS_KEY) {
  const r = await fetch(`${process.env.RELAY_URL}/bars?symbol=SPY`, { headers: { 'X-Access-Key': process.env.CHARTS_ACCESS_KEY } });
  if (!r.ok) console.log(`Relay /bars: ${r.status} ${(await r.text()).slice(0, 160)}`);
  else {
    const rows = await r.json();
    const last = rows[rows.length - 1];
    console.log(`Relay /bars (SPY): ${rows.length} bars, latest ${last ? et(new Date(last[0] * 1000).toISOString()) + ' ET, ' + Math.round((Date.now() / 1000 - last[0]) / 60) + ' min ago' : 'none'}`);
  }
}
