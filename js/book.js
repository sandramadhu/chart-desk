// Your books, from the relay's /book (signal-generator's ledger and weekly design),
// and the weekly design's exit tests computed from EODHD's daily prices the way
// sigrunner computes them: ATR40 is the plain mean of the last 40 true ranges of
// unadjusted prices; momentum is the 10-week over the 40-week average of weekly
// closes; the stop trails the highest close since the fill by 12.5 x ATR40,
// tightening to 6 x once a close has been 30% above its 50-session average.

const RULES = { k: 12.5, blowoff: 0.30, kBlown: 6 };
/** The weekly designs whose stop is this one (sigrunner/shadow.py's W13-GB rules). */
export const STOP_DESIGNS = new Set(['W13-GB', 'W13-GB-SC3']);

const ORDER = (b) => (b.kind === 'weekly' ? '0' : '1') + b.label;
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

/**
 * The strategy a book follows: what sigrunner last ran (its design state on the book branch), else what its config
 * says applies from today, else the engine arm the ledger names it after.
 */
function strategyOf(name, data) {
  const [kind, arm] = name.split(':');
  const cfg = data?.config?.[kind];
  if (kind === 'weekly') {
    if (data?.design?.design) return data.design.design;
    if (cfg?.design && (!cfg.design_from || cfg.design_from <= today())) return cfg.design;
    return arm;
  }
  const st = data?.monthlyDesign;
  if (st?.design && st.sleeve === arm) return st.design;
  if (cfg?.design && cfg.design_sleeve === arm && (!cfg.design_from || cfg.design_from <= today())) return cfg.design;
  return arm;
}

/** { books: [{ id, name, label, kind, cash, holdings, lots, fills }], entries, design } */
export function parseBooks(data) {
  const books = [];
  for (const [acct, led] of Object.entries(data?.ledgers || {})) {
    const events = [...(led.events || [])].sort((a, b) => String(a.utc).localeCompare(String(b.utc)));
    for (const [name, b] of Object.entries(led.books || {})) {
      const run = {};
      const fills = {};
      for (const e of events) {
        if (e.book !== name || !e.ticker) continue;
        const L = (run[e.ticker] ||= { shares: 0, cost: 0, since: null });
        const t = Date.parse(e.utc) / 1000;
        if (e.kind === 'fill' && Number.isFinite(e.shares) && Number.isFinite(e.price)) {
          // buy opens a position, add adds to one, trim sells part of one, sell closes it
          const before = L.shares;
          const act = e.side === 'buy'
            ? (before > 1e-9 ? 'add' : 'buy')
            : (before - e.shares > 1e-6 ? 'trim' : 'sell');
          if (e.side === 'buy') {
            if (L.shares <= 1e-9) { L.shares = 0; L.cost = 0; L.since = t; }
            L.shares += e.shares;
            L.cost += e.shares * e.price;
          } else {
            const part = L.shares > 0 ? Math.min(1, e.shares / L.shares) : 1;
            L.cost -= L.cost * part;
            L.shares -= e.shares;
          }
          (fills[e.ticker] ||= []).push({ t, side: e.side, act, shares: e.shares, before, price: e.price });
        } else if (e.kind === 'set' && Number.isFinite(e.shares)) {
          // a correction of the share count: the average cost carries over
          const avg = L.shares > 1e-9 ? L.cost / L.shares : null;
          L.shares = e.shares;
          if (avg != null) L.cost = avg * e.shares;
        }
      }
      const holdings = Object.fromEntries(Object.entries(b.holdings || {}).filter(([, s]) => s > 1e-9));
      const lots = {};
      for (const [t, shares] of Object.entries(holdings)) {
        const L = run[t];
        lots[t] = { shares, avg: L && L.shares > 1e-9 && L.cost > 0 ? L.cost / L.shares : null, since: L?.since ?? null };
      }
      books.push({
        id: `book:${acct}:${name}`, name, label: strategyOf(name, data), arm: name.split(':').slice(1).join(':'), kind: name.split(':')[0],
        cash: b.cash, holdings, lots, fills,
      });
    }
  }
  books.sort((a, b) => ORDER(a).localeCompare(ORDER(b)));
  // Two books on one strategy keep apart by their arm's name.
  for (const b of books) {
    if (books.filter((x) => x.label === b.label).length > 1) b.label = `${b.label} (${b.arm})`;
  }
  return { books, entries: data?.design?.entries || {}, design: data?.design?.design || null };
}

export const codeOf = (ticker) => `${ticker}.US`;
export const tickerOf = (code) => (code.endsWith('.US') ? code.slice(0, -3) : null);

/** The books that hold `code` now, with the lot in each. */
export function holdingsOf(parsed, code) {
  const t = tickerOf(code);
  if (!parsed || !t) return [];
  return parsed.books.filter((b) => b.lots[t]).map((b) => ({ book: b, lot: b.lots[t] }));
}

/** Every fill of `code` in every book (also positions since sold). */
export function fillsOf(parsed, code) {
  const t = tickerOf(code);
  if (!parsed || !t) return [];
  return parsed.books.flatMap((b) => (b.fills[t] || []).map((f) => ({ ...f, book: b.label })));
}

function atr40(rows) {
  const n = rows.length;
  if (n < 41) return null;
  let sum = 0;
  for (let i = n - 40; i < n; i++) {
    const r = rows[i];
    const pc = rows[i - 1].close;
    sum += Math.max(r.high - r.low, Math.abs(r.high - pc), Math.abs(r.low - pc));
  }
  return sum / 40;
}

/** 10-week over 40-week average of each week's last close (weeks starting Monday). */
export function momentum(rows) {
  const weeks = [];
  let key = null;
  for (const r of rows) {
    const day = Math.floor(r.time / 86400);
    const k = day - ((new Date(r.time * 1000).getUTCDay() + 6) % 7);
    if (k !== key) { weeks.push(r.close); key = k; } else weeks[weeks.length - 1] = r.close;
  }
  if (weeks.length < 40) return null;
  const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  return avg(weeks.slice(-10)) / avg(weeks.slice(-40));
}

/**
 * The weekly design's exit tests for a holding entered at `entrySignal` (a date),
 * from unadjusted daily rows ({ time, high, low, close, adj }) and SPY's.
 */
export function weeklyExit(rows, entrySignal, spyRows) {
  const n = rows.length;
  const atr = atr40(rows);
  if (!atr || !entrySignal) return null;
  const sigT = Date.parse(entrySignal + 'T00:00:00Z') / 1000;
  let first = rows.findIndex((r) => r.time > sigT);
  if (first < 0) first = n - 1;
  let peak = -Infinity;
  for (let i = first; i < n; i++) peak = Math.max(peak, rows[i].close);
  const adj = rows.map((r) => r.adj || r.close);
  let blownAt = null;
  for (let i = Math.max(first, 49); i < n && blownAt == null; i++) {
    let s = 0;
    for (let j = i - 49; j <= i; j++) s += adj[j];
    if (adj[i] / (s / 50) - 1 >= RULES.blowoff) blownAt = rows[i].time;
  }
  const k = blownAt != null ? RULES.kBlown : RULES.k;
  return {
    atr, peak, k, blownAt, stop: peak - k * atr, close: rows[n - 1].close,
    mad: momentum(rows), spyMad: spyRows?.length ? momentum(spyRows) : null, firstFill: rows[first]?.time ?? null,
  };
}
