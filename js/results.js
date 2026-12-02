// Past earnings reports, as on TradingView's earnings markers, from free sources:
// SEC EDGAR (through the relay's /results) for each report's date and time and the
// reported (GAAP) diluted EPS and revenue; Finnhub for the adjusted EPS, its estimate and the surprise
// (its free plan: the last 4 quarters) and the revenue estimate (about the last month).

const DAY = 86400e3;
const ms = (d) => Date.parse(d + 'T00:00:00Z');
const len = (f) => (f.start ? (ms(f.end) - ms(f.start)) / DAY : null);

const etParts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
/** bmo, amc or dmh from the filing's acceptance time (filed with, or just after, the release). */
function timing(at) {
  if (!at) return '';
  const p = {};
  for (const x of etParts.formatToParts(new Date(at))) p[x.type] = x.value;
  const mins = +p.hour * 60 + +p.minute;
  return mins < 570 ? 'bmo' : mins >= 960 ? 'amc' : 'dmh';
}

/** One value per period (start, end): the latest 10-Q or 10-K filing that reports it. */
function periods(concept, unit) {
  const facts = concept?.units?.[unit] || [];
  const best = new Map();
  for (const f of facts) {
    if (!/^10-[QK]/.test(f.form || '') || !f.start) continue;
    const k = f.start + '|' + f.end;
    const cur = best.get(k);
    if (!cur || f.filed > cur.filed) best.set(k, f);
  }
  return [...best.values()];
}

/**
 * Quarters (about 3 months) by their end date. Fourth fiscal quarters, which the annual report covers only as a whole
 * year, are the year less its first three quarters: exact for revenue, close for EPS (share counts move).
 */
function quarters(concept, unit) {
  const all = periods(concept, unit);
  const q = all.filter((f) => len(f) >= 80 && len(f) <= 100).map((f) => ({ start: f.start, end: f.end, val: f.val }));
  for (const y of all.filter((f) => len(f) >= 350 && len(f) <= 380)) {
    if (q.some((x) => Math.abs(ms(x.end) - ms(y.end)) < 5 * DAY)) continue;
    const inside = q.filter((x) => ms(x.start) >= ms(y.start) - 5 * DAY && ms(x.end) < ms(y.end) - 20 * DAY)
      .sort((a, b) => a.end.localeCompare(b.end));
    if (inside.length !== 3) continue;
    q.push({ start: inside[2].end, end: y.end, val: y.val - inside.reduce((s, x) => s + x.val, 0), derived: true });
  }
  return q.sort((a, b) => a.end.localeCompare(b.end));
}

/** The revenue concept the company reports under now (companies switch tags over the years). */
function revenueQuarters(concepts) {
  let best = [];
  for (const c of concepts || []) {
    const q = quarters(c, 'USD');
    if (q.length && (!best.length || q[q.length - 1].end > best[best.length - 1].end)) best = q;
  }
  return best;
}

const near = (a, b, days) => Math.abs(ms(a) - ms(b)) <= days * DAY;

/**
 * The last `count` reports, newest first: { date, timing, periodEnd, eps: { gaap, gaapDerived, std, estimate, surprise,
 * surprisePct }, revenue: { reported, derived, estimate, surprise, surprisePct } }.
 * `eps4` is Finnhub's /stock/earnings list; `calendar` its earnings calendar entries (past and coming).
 */
/** The quarter after one ending on `end`: 3 months on, kept at the month's end when it ended on one (Jul 31, Oct 31). */
function nextQuarterEnd(end) {
  const d = new Date(ms(end));
  const monthEnd = new Date(d.getTime() + DAY).getUTCDate() === 1;
  const n = monthEnd ? new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 4, 0)) : new Date(d.getTime() + 91 * DAY);
  return n.toISOString().slice(0, 10);
}

export function pastReports(sec, { eps4 = [], calendar = [], count = 8 } = {}) {
  const r = sec?.submissions?.filings?.recent;
  if (!r?.form) return [];
  const reports = [];
  for (let i = 0; i < r.form.length; i++) {
    if (r.form[i] !== '8-K' || !String(r.items?.[i] || '').includes('2.02')) continue;
    const date = r.filingDate[i];
    if (reports.some((x) => x.date === date)) continue;
    reports.push({ date, timing: timing(r.acceptanceDateTime?.[i]) });
  }
  reports.sort((a, b) => b.date.localeCompare(a.date));
  const eq = quarters(sec.eps, 'USD/shares');
  const rq = revenueQuarters(sec.revenue);
  const ends = [...new Set([...eq, ...rq].map((x) => x.end))].sort();
  const out = [];
  for (const rep of reports) {
    // the quarter it reports: the latest one that ended in the ~3.5 months before the release
    let end = ends.filter((e) => e < rep.date && ms(rep.date) - ms(e) <= 105 * DAY).pop();
    // the release comes days or weeks before the 10-Q: the quarter after the last one filed (its figures from Finnhub)
    if (!end && ends.length) {
      const next = nextQuarterEnd(ends[ends.length - 1]);
      if (next < rep.date && ms(rep.date) - ms(next) <= 105 * DAY) end = next;
    }
    if (!end) continue;
    if (out.some((x) => x.periodEnd === end)) continue; // a second filing on the same quarter (an amendment)
    const e = eq.find((x) => x.end === end);
    const v = rq.find((x) => x.end === end);
    // Finnhub's quarter: its period can be the calendar quarter's end, up to two months after a fiscal quarter's
    // (Marvell's quarter to Oct 31 is its 2026-12-31): the nearest from 12 days before to 75 days after
    const gap = (x) => (ms(x.period) - ms(end)) / DAY;
    const fh = eps4.filter((x) => x.period && gap(x) >= -12 && gap(x) <= 75).sort((a, b) => Math.abs(gap(a)) - Math.abs(gap(b)))[0];
    const cal = calendar.find((x) => x.date && near(x.date, rep.date, 3));
    const revEst = cal?.revenueEstimate ?? null;
    const rev = v?.val ?? cal?.revenueActual ?? null;
    // The surprise is the adjusted EPS (what the estimates forecast, and TradingView's "Reported") against the
    // estimate; GAAP's stands in when there's no adjusted figure
    const gaap = e?.val ?? null;
    const std = fh?.actual ?? cal?.epsActual ?? null;
    const epsEst = fh?.estimate ?? cal?.epsEstimate ?? null;
    const actual = std ?? gaap;
    const hasBoth = actual != null && epsEst != null;
    out.push({
      date: rep.date, timing: rep.timing || cal?.hour || '', periodEnd: end,
      eps: {
        gaap, gaapDerived: !!e?.derived, std, estimate: epsEst,
        surprise: hasBoth ? actual - epsEst : null,
        surprisePct: hasBoth && epsEst !== 0 ? ((actual - epsEst) / Math.abs(epsEst)) * 100 : null,
      },
      revenue: {
        reported: rev, derived: !!v?.derived, estimate: revEst,
        surprise: rev != null && revEst ? rev - revEst : null,
        surprisePct: rev != null && revEst ? ((rev - revEst) / revEst) * 100 : null,
      },
    });
    if (out.length >= count) break;
  }
  return out;
}

/**
 * Quarterly growth, newest first: [{ end, eps: { val, prev, pct, derived }, rev: { ... } }], each quarter against the
 * same quarter a year before (from the same SEC figures as the reports above). A year-ago loss has no growth %.
 */
export function growth(sec, count = 6) {
  if (!sec) return [];
  const eq = quarters(sec.eps, 'USD/shares');
  const rq = revenueQuarters(sec.revenue);
  const yoy = (list, end) => {
    const cur = list.find((x) => x.end === end);
    if (!cur) return { val: null, prev: null, pct: null };
    const prev = list.find((x) => Math.abs(ms(x.end) - (ms(end) - 365 * DAY)) <= 20 * DAY);
    const pct = prev && prev.val > 0 ? ((cur.val - prev.val) / prev.val) * 100 : null;
    return { val: cur.val, prev: prev?.val ?? null, pct, derived: !!cur.derived };
  };
  const ends = [...new Set([...eq, ...rq].map((x) => x.end))].sort();
  return ends.slice(-count).reverse().map((end) => ({ end, eps: yoy(eq, end), rev: yoy(rq, end) }));
}
