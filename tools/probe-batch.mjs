// How far back Finnhub's free earnings calendar goes (all companies per call), and the SEC's one-call company facts.
const key = process.env.FINNHUB_API_KEY;
for (const [from, to] of [['2026-10-20', '2026-10-29'], ['2026-07-20', '2026-07-29'], ['2026-04-20', '2026-04-29'], ['2025-11-17', '2025-11-26']]) {
  const r = await fetch(`https://finnhub.io/api/v1/calendar/earnings?from=${from}&to=${to}&token=${key}`);
  const j = r.ok ? await r.json() : null;
  const rows = j?.earningsCalendar || [];
  console.log(`calendar ${from}..${to}: HTTP ${r.status}, ${rows.length} rows, ${rows.filter((x) => x.epsActual != null).length} with EPS actual, ${rows.filter((x) => x.revenueActual != null).length} with revenue actual`);
}
const t = Date.now();
const f = await fetch('https://data.sec.gov/api/xbrl/companyfacts/CIK0001835632.json', { headers: { 'User-Agent': 'Chart Desk personal charting tool' } });
const txt = await f.text();
console.log(`SEC companyfacts (MRVL): HTTP ${f.status}, ${(txt.length / 1e6).toFixed(1)} MB, ${Date.now() - t} ms`);
