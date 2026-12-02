// Earnings-date announcements found in company news, through the relay. Prints dates and headlines only.
const relay = process.env.RELAY_URL;
const access = process.env.CHARTS_ACCESS_KEY || '';
for (const s of ['OKTA', 'MRVL', 'AVGO', 'ORCL', 'COST', 'ADBE', 'MU', 'NKE', 'FDX', 'LULU']) {
  const r = await fetch(`${relay}/datenews?symbol=${s}&key=${encodeURIComponent(access)}`, { headers: { 'X-Access-Key': access } });
  const j = await r.json();
  const c = await (await fetch(`${relay}/earnings?symbol=${s}&from=${new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 10)}&to=${new Date(Date.now() + 90 * 864e5).toISOString().slice(0, 10)}&key=${encodeURIComponent(access)}`, { headers: { 'X-Access-Key': access } })).json();
  const cal = (c.earningsCalendar || []).map((e) => `${e.date} ${e.hour}`).join(', ');
  console.log(`${s.padEnd(5)} news: ${j.date ? `${j.date} ${j.when} | ${j.headline} (${j.source}, ${new Date(j.at * 1000).toISOString().slice(0, 10)})` : JSON.stringify(j)} | calendar: ${cal}`);
}
