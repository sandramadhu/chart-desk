// Portfolio analytics: each book replayed day by day from its ledger (fills and share corrections, in today's
// shares), valued at each day's close, against SPY bought with the same starting cash at the open of the book's
// first day. Figures: value, return, SPY over the same days, maximum drawdown, closed trades (win rate, average
// win and loss), open positions and exposure by sector.

const nyDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const etDate = (t) => nyDate.format(new Date(t * 1000));

/**
 * book: { cash, timeline: [{ t, ticker, kind: 'fill' | 'set', side, act, shares, price }] }
 * days: [{ date: 'YYYY-MM-DD', time }] trading days; priceOf(ticker, dayIndex): that day's close (or the last before);
 * spy: { open: [], close: [] } by day index.
 */
export function replay(book, days, priceOf, spy) {
  const ev = [...(book.timeline || [])].sort((a, b) => a.t - b.t);
  if (!ev.length || !days.length) return null;
  // the cash before the first fill: today's cash plus what the fills spent
  let flows = 0;
  for (const e of ev) if (e.kind === 'fill') flows += (e.side === 'buy' ? 1 : -1) * e.shares * e.price;
  const start = (book.cash || 0) + flows;
  const first = etDate(ev[0].t);
  const i0 = days.findIndex((d) => d.date >= first);
  if (i0 < 0 || !(start > 0) || !(spy.open[i0] > 0)) return null;
  const spyShares = start / spy.open[i0];
  let cash = start;
  const pos = new Map(); // ticker -> { shares, cost, opened, realized, invested, closed }
  const trades = [];
  const apply = (e) => {
    let p = pos.get(e.ticker);
    if (e.kind === 'set') {
      if (!p) { p = { shares: 0, cost: 0, opened: e.t, realized: 0, invested: 0, closed: false }; pos.set(e.ticker, p); }
      const avg = p.shares > 1e-9 ? p.cost / p.shares : 0;
      p.shares = e.shares;
      p.cost = avg * e.shares;
      return;
    }
    const amount = e.shares * e.price;
    if (e.side === 'buy') {
      if (!p || p.closed || p.shares <= 1e-9) {
        // a new position (a sale's rounding leftover, if any, is cleared into cash at its last price)
        if (p?.shares > 1e-9) cash += p.shares * e.price;
        p = { shares: 0, cost: 0, opened: e.t, realized: 0, invested: 0, closed: false };
        pos.set(e.ticker, p);
      }
      p.shares += e.shares;
      p.cost += amount;
      p.invested += amount;
      cash -= amount;
    } else {
      if (!p) return;
      const avg = p.shares > 1e-9 ? p.cost / p.shares : e.price;
      p.realized += e.shares * (e.price - avg);
      p.cost -= avg * Math.min(e.shares, p.shares);
      p.shares -= e.shares;
      cash += amount;
      if (e.act === 'sell') {
        p.closed = true;
        trades.push({ ticker: e.ticker, opened: p.opened, closed: e.t, pnl: p.realized, pct: p.invested > 0 ? (p.realized / p.invested) * 100 : null });
      }
    }
  };
  const curve = [];
  let k = 0;
  for (let i = i0; i < days.length; i++) {
    const d = days[i].date;
    while (k < ev.length && etDate(ev[k].t) <= d) apply(ev[k++]);
    let v = cash;
    for (const [t, p] of pos) if (p.shares > 1e-9) v += p.shares * (priceOf(t, i) ?? (p.cost / p.shares));
    curve.push({ i, time: days[i].time, value: v, spy: spyShares * spy.close[i] });
  }
  const last = curve[curve.length - 1];
  const open = [...pos.entries()].filter(([, p]) => !p.closed && p.shares > 1e-9)
    .map(([t, p]) => ({ ticker: t, shares: p.shares, value: p.shares * (priceOf(t, days.length - 1) ?? p.cost / p.shares), cost: p.cost })); // at cost when no price
  return { start, first, i0, curve, trades, open, cash, value: last.value, spyValue: last.spy };
}

/** Several books as one: values added day by day; each book's SPY is its own starting cash at its own first day. */
export function combine(results) {
  const rs = results.filter(Boolean);
  if (!rs.length) return null;
  const byI = new Map();
  for (const r of rs) {
    for (const c of r.curve) {
      const x = byI.get(c.i) || { i: c.i, time: c.time, value: 0, spy: 0, start: 0 };
      x.value += c.value;
      x.spy += c.spy;
      x.start += r.start;
      byI.set(c.i, x);
    }
  }
  const curve = [...byI.values()].sort((a, b) => a.i - b.i);
  const last = curve[curve.length - 1];
  return {
    start: rs.reduce((a, r) => a + r.start, 0), first: rs.map((r) => r.first).sort()[0], curve,
    trades: rs.flatMap((r) => r.trades), open: rs.flatMap((r) => r.open), cash: rs.reduce((a, r) => a + r.cash, 0),
    value: last.value, spyValue: last.spy,
  };
}

/** The figures shown for a replayed book (or group). */
export function stats(r) {
  if (!r) return null;
  // returns on the capital in play each day (a group adds a book's capital on its first day)
  const series = r.curve.map((c) => ({ time: c.time, ret: (c.value / (c.start ?? r.start) - 1) * 100, spy: (c.spy / (c.start ?? r.start) - 1) * 100 }));
  let peak = -Infinity;
  let maxDD = 0;
  for (const s of series) {
    const idx = 1 + s.ret / 100;
    peak = Math.max(peak, idx);
    maxDD = Math.min(maxDD, (idx / peak - 1) * 100);
  }
  const last = series[series.length - 1];
  const closed = r.trades.filter((t) => t.pct != null);
  const wins = closed.filter((t) => t.pnl > 0);
  const losses = closed.filter((t) => t.pnl <= 0);
  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = -losses.reduce((s, t) => s + t.pnl, 0);
  return {
    series, value: r.value, start: r.start, ret: last.ret, spyRet: last.spy, vs: last.ret - last.spy, maxDD,
    closed: closed.length, winRate: closed.length ? (wins.length / closed.length) * 100 : null,
    avgWin: mean(wins.map((t) => t.pct)), avgLoss: mean(losses.map((t) => t.pct)),
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
    open: r.open, trades: [...r.trades].sort((a, b) => b.closed - a.closed), first: r.first,
  };
}
