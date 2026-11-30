// Bars: time zones, timeframe aggregation and the indicators the chart and the
// details panel use. A bar is { time (unix seconds, UTC), open, high, low, close, volume }.

const fmts = new Map();
function wallFmt(tz) {
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    fmts.set(tz, f);
  }
  return f;
}

const offsets = new Map();
/** Seconds to add to a UTC time to get the wall-clock time in `tz`. */
export function tzOffset(t, tz) {
  if (!tz || tz === 'UTC') return 0;
  const key = tz + '|' + Math.floor(t / 900);
  let v = offsets.get(key);
  if (v === undefined) {
    const p = {};
    for (const x of wallFmt(tz).formatToParts(new Date(Math.floor(t) * 1000))) p[x.type] = x.value;
    const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) / 1000;
    v = Math.round((wall - Math.floor(t)) / 60) * 60;
    offsets.set(key, v);
  }
  return v;
}

/** Unix seconds of a wall-clock time in `tz`. */
export function zonedToUtc(y, m, d, hh, mm, tz) {
  const guess = Date.UTC(y, m - 1, d, hh, mm) / 1000;
  let t = guess - tzOffset(guess, tz);
  const off2 = tzOffset(t, tz);
  if (guess - off2 !== t) t = guess - off2;
  return t;
}

let tzLocal = null;
export function localTz() {
  if (tzLocal) return tzLocal;
  try { tzLocal = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { tzLocal = 'UTC'; }
  return tzLocal;
}

function aggregate(bars, keyOf) {
  const out = [];
  let cur = null;
  let key;
  for (const b of bars) {
    const k = keyOf(b.time);
    if (cur && k === key) {
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close;
      cur.volume += b.volume;
    } else {
      cur = { time: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume };
      out.push(cur);
      key = k;
    }
  }
  return out;
}

const weekKey = (t) => { const day = Math.floor(t / 86400); return day - ((new Date(t * 1000).getUTCDay() + 6) % 7); };
const monthKey = (t) => { const d = new Date(t * 1000); return d.getUTCFullYear() * 12 + d.getUTCMonth(); };
const fixedKey = (sec) => (t) => Math.floor(t / sec);
// US 4-hour bars follow the session: 9:30-13:30 and 13:30-16:00 ET.
const usSession4hKey = (t) => {
  const wall = t + tzOffset(t, 'America/New_York');
  const day = Math.floor(wall / 86400);
  const mins = (wall - day * 86400) / 60;
  return day * 10 + Math.floor((mins - 570) / 240);
};

/**
 * Each daily row's split factor: what its prices are multiplied by to be on today's share basis. EODHD's close is
 * unadjusted and its adjusted close takes out splits and dividends, so a split shows as a jump of their ratio by
 * the split's size (a dividend moves it by well under 1%). Rows without an adjusted close are taken as unsplit.
 */
export function splitFactors(rows) {
  const n = rows.length;
  const s = new Array(n).fill(1);
  for (let i = n - 1; i > 0; i--) {
    const a = rows[i];
    const b = rows[i - 1];
    let g = 1;
    if (a.adj && a.close && b.adj && b.close) {
      const r = (b.adj / b.close) / (a.adj / a.close);
      if (r < 0.8 || r > 1.25) g = r;
    }
    s[i - 1] = s[i] * g;
  }
  return s;
}

const splitMemo = new WeakMap();
/** Daily rows on today's share basis (prices times the split factor, volume divided by it); memoised. */
export function splitAdjusted(rows) {
  if (!rows?.length) return rows;
  const hit = splitMemo.get(rows);
  if (hit && hit.n === rows.length && hit.last === rows[rows.length - 1].close) return hit.out;
  const s = splitFactors(rows);
  const out = rows.map((r, i) => (s[i] === 1 ? r : {
    ...r, open: r.open * s[i], high: r.high * s[i], low: r.low * s[i], close: r.close * s[i], volume: r.volume / s[i],
  }));
  splitMemo.set(rows, { n: rows.length, last: rows[rows.length - 1].close, out });
  return out;
}

/**
 * Bars for a timeframe from the source rows. Daily rows carry `adj` (the
 * dividend- and split-adjusted close). Daily prices are always on today's share
 * basis (split-adjusted); with `adjusted` on, dividends are taken out too.
 */
export function buildBars(rows, tf, { kind, adjusted }) {
  let bars = rows;
  if (tf.src === 'd') {
    const s = splitFactors(rows);
    bars = rows.map((r, i) => {
      const f = adjusted && r.adj && r.close ? r.adj / r.close : s[i];
      return { time: r.time, open: r.open * f, high: r.high * f, low: r.low * f, close: r.close * f, volume: r.volume / s[i] };
    });
  } else {
    bars = rows.map((r) => ({ time: r.time, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume }));
    // the regular session only (9:30 am to 4 pm New York), when extended hours are off
    if (tf.rth) bars = bars.filter((b) => { const m = (((b.time + tzOffset(b.time, 'America/New_York')) % 86400) + 86400) % 86400 / 60; return m >= 570 && m < 960; });
  }
  if (tf.agg === 'w') return aggregate(bars, weekKey);
  if (tf.agg === 'm') return aggregate(bars, monthKey);
  if (tf.agg === 'fixed') return aggregate(bars, fixedKey(tf.sec));
  if (tf.agg === '4h') return aggregate(bars, kind === 'us' ? usSession4hKey : fixedKey(14400));
  return bars;
}

export function sma(values, n) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= n) sum -= values[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

export function ema(values, n) {
  const out = new Array(values.length).fill(null);
  const k = 2 / (n + 1);
  let prev = null;
  let seed = 0;
  for (let i = 0; i < values.length; i++) {
    if (i < n) {
      seed += values[i];
      if (i === n - 1) { prev = seed / n; out[i] = prev; }
      continue;
    }
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/** Wilder's average true range; null until n bars exist. */
export function atr(bars, n) {
  if (bars.length <= n) return null;
  let a = 0;
  for (let i = 1; i <= n; i++) a += trueRange(bars[i], bars[i - 1]);
  a /= n;
  for (let i = n + 1; i < bars.length; i++) a = (a * (n - 1) + trueRange(bars[i], bars[i - 1])) / n;
  return a;
}
function trueRange(b, prev) {
  return Math.max(b.high - b.low, Math.abs(b.high - prev.close), Math.abs(b.low - prev.close));
}
