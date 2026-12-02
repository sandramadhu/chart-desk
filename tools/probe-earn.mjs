// A company's latest earnings reports as the app builds them (SEC + Finnhub through the relay). Prints figures only.
import { pastReports } from '../js/results.js';
const relay = process.env.RELAY_URL;
const access = process.env.CHARTS_ACCESS_KEY || '';
const get = async (path) => {
  const r = await fetch(`${relay}${path}${path.includes('?') ? '&' : '?'}key=${encodeURIComponent(access)}`, { headers: { 'X-Access-Key': access } });
  return r.ok ? r.json() : { error: r.status };
};
for (const s of ['MRVL', 'AAPL']) {
  const [sec, eps4] = await Promise.all([get(`/results?symbol=${s}`), get(`/eps?symbol=${s}`)]);
  const r = sec?.submissions?.filings?.recent;
  if (r) for (let i = 0; i < 6; i++) console.log(`filing ${r.form[i]} ${r.filingDate[i]} items ${r.items?.[i] || ''} report ${r.reportDate?.[i] || ''}`);
  const eq = (sec.eps?.units?.['USD/shares'] || []).slice(-4).map((x) => `${x.start}..${x.end} ${x.val} ${x.form}`);
  console.log('SEC EPS (last 4):', eq.join(' | '));
  console.log('Finnhub eps:', JSON.stringify(Array.isArray(eps4) ? eps4.slice(0, 3) : eps4));
  for (const x of pastReports(sec, { eps4: Array.isArray(eps4) ? eps4 : [] }).slice(0, 3)) console.log('report', JSON.stringify(x));
}
