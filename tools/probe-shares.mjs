// Shares outstanding: Finnhub's company profile against the SEC filings the relay reads. Prints counts only, never keys.
const key = process.env.FINNHUB_API_KEY;
const relay = process.env.RELAY_URL;
const access = process.env.CHARTS_ACCESS_KEY;
for (const s of ['SNAP', 'GOOGL', 'GOOG', 'AAPL', 'NVDA', 'BRK.B', 'META', 'SNDK']) {
  let fh = '—';
  try {
    const r = await fetch(`https://finnhub.io/api/v1/stock/profile2?symbol=${s}&token=${key}`);
    const j = await r.json();
    fh = r.ok ? `shares ${j.shareOutstanding}M, cap ${j.marketCapitalization}M` : `HTTP ${r.status}`;
  } catch (e) { fh = 'failed'; }
  let sec = '—';
  if (relay) {
    try {
      const r = await fetch(`${relay}/results?symbol=${s}&key=${encodeURIComponent(access || '')}`, { headers: access ? { 'X-Access-Key': access } : {} });
      const j = await r.json();
      const last = (c) => (c?.units?.shares || []).slice(-1)[0];
      const a = last(j.shares); const b = last(j.sharesBasic);
      sec = `${j.cover ? `every class ${(j.cover.n / 1e6).toFixed(0)}M (${j.cover.form} filed ${j.cover.date}), ` : 'no class counts, '}cover ${a ? `${(a.val / 1e6).toFixed(0)}M ${a.end}` : 'none'}, basic ${b ? `${(b.val / 1e6).toFixed(0)}M ${b.end}` : 'none'}${j.error ? ` (${j.error})` : ''}`;
    } catch (e) { sec = 'failed'; }
  }
  console.log(`${s.padEnd(6)} Finnhub: ${fh} | SEC: ${sec}`);
}
