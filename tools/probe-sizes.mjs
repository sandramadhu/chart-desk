// How big the things the page keeps in the browser are, with real data from the relay. Sizes and counts only.
const relay = process.env.RELAY_URL;
const key = process.env.CHARTS_ACCESS_KEY || '';
const get = async (p) => { const r = await fetch(`${relay}${p}${p.includes('?') ? '&' : '?'}key=${encodeURIComponent(key)}`, { headers: { 'X-Access-Key': key } }); return r.ok ? r.text() : ''; };
const kb = (s) => (s.length / 1024).toFixed(0) + ' KB';
const day = (k) => new Date(Date.now() + k * 864e5).toISOString().slice(0, 10);
let rows = [];
for (let k = -45; k < 120; k += 10) { const t = await get(`/earnings?from=${day(k)}&to=${day(Math.min(k + 9, 119))}`); try { rows = rows.concat(JSON.parse(t).earningsCalendar || []); } catch {} }
const kept = rows.map((e) => ({ symbol: e.symbol, date: e.date, hour: e.hour || '', epsEstimate: e.epsEstimate, epsActual: e.epsActual, revenueEstimate: e.revenueEstimate, revenueActual: e.revenueActual, quarter: e.quarter, year: e.year }));
console.log(`SIZE earningsCal: ${rows.length} rows, ${kb(JSON.stringify({ at: 0, rows: kept }))}`);
const idx5 = JSON.parse(await get('/index?which=sp500') || '{}'); const idx4 = JSON.parse(await get('/index?which=sp400') || '{}');
const us = new Set([...Object.keys(idx5.members || {}), ...Object.keys(idx4.members || {})]);
const mine = kept.filter((e) => us.has(e.symbol));
console.log(`SIZE earningsCal, S&P 500+400 only: ${mine.length} rows, ${kb(JSON.stringify({ at: 0, rows: mine }))}`);
console.log(`SIZE index.sp500: ${kb(JSON.stringify(idx5))}; index.sp400: ${kb(JSON.stringify(idx4))}`);
console.log(`SIZE rsScores: ${kb(await get('/rs'))}`);
const res = await get('/results?symbol=AAPL');
console.log(`SIZE /results AAPL (not kept as is): ${kb(res)}`);
