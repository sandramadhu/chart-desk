// Market hours. US listings follow the NYSE session (9:30-16:00 ET, 13:00 on
// early-close days), with NYSE's published holidays for 2026-2028.
import { zonedToUtc } from './bars.js';

const HOLIDAYS = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07',
  '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06',
  '2027-11-25', '2027-12-24',
  '2028-01-17', '2028-02-21', '2028-04-14', '2028-05-29', '2028-06-19', '2028-07-04', '2028-09-04', '2028-11-23',
  '2028-12-25',
]);
const EARLY_CLOSE = new Set(['2026-11-27', '2026-12-24', '2027-11-26', '2028-07-03', '2028-11-24']);

const ET = 'America/New_York';
const etFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: ET, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', weekday: 'short',
});
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function etParts(date) {
  const p = {};
  for (const x of etFmt.formatToParts(date)) p[x.type] = x.value;
  return { y: +p.year, m: +p.month, d: +p.day, ymd: `${p.year}-${p.month}-${p.day}`, mins: +p.hour * 60 + +p.minute, dow: DOW.indexOf(p.weekday) };
}

/** 'us' for exchange listings, 'fx' for currency pairs, 'crypto' for coins. */
export function marketKind(meta) {
  const ex = String(meta?.exchange || '').toUpperCase();
  if (ex === 'FOREX') return 'fx';
  if (ex === 'CC') return 'crypto';
  if (ex === 'GBOND') return 'bond';
  return 'us';
}

/** A 1 pm close (the day after Thanksgiving, Christmas Eve, ...). */
export const isEarlyClose = (ymd) => EARLY_CLOSE.has(ymd);

export function isUsTradingDay(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow > 0 && dow < 6 && !HOLIDAYS.has(ymd);
}

function addDays(y, m, d, k) {
  const t = new Date(Date.UTC(y, m - 1, d + k));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), dow: t.getUTCDay(),
    ymd: t.toISOString().slice(0, 10) };
}

/** { open, label, next? } where next is the unix time of the next open. */
const statusMemo = new Map();
export function marketStatus(kind, now) {
  if (now) return marketStatusAt(kind, now);
  const sec = Math.floor(Date.now() / 1000);
  const hit = statusMemo.get(kind);
  if (hit && hit.sec === sec) return hit.v;
  const v = marketStatusAt(kind, new Date());
  statusMemo.set(kind, { sec, v });
  return v;
}
function marketStatusAt(kind, now) {
  if (kind === 'crypto') return { open: true, label: 'Open 24/7' };
  const e = etParts(now);
  if (kind === 'fx') {
    const closed = (e.dow === 5 && e.mins >= 1020) || e.dow === 6 || (e.dow === 0 && e.mins < 1020);
    if (!closed) return { open: true, label: 'Market open' };
    const k = e.dow === 5 ? 2 : e.dow === 6 ? 1 : 0;
    const s = addDays(e.y, e.m, e.d, k);
    return { open: false, label: 'Market closed', next: zonedToUtc(s.y, s.m, s.d, 17, 0, ET) };
  }
  if (kind === 'bond') {
    // Treasury yields: the US bond market's core hours, 8 am to 5 pm ET on US trading days (they move overnight too,
    // more slowly; the last quote stays until 8 am)
    if (isUsTradingDay(e.ymd) && e.mins >= 480 && e.mins < 1020) return { open: true, label: 'Market open', closes: zonedToUtc(e.y, e.m, e.d, 17, 0, ET) };
    for (let k = 0; k < 14; k++) {
      const s = addDays(e.y, e.m, e.d, k);
      if (!isUsTradingDay(s.ymd) || (k === 0 && e.mins >= 480)) continue;
      return { open: false, label: 'Market closed', next: zonedToUtc(s.y, s.m, s.d, 8, 0, ET) };
    }
    return { open: false, label: 'Market closed' };
  }
  const closeMins = EARLY_CLOSE.has(e.ymd) ? 780 : 960;
  if (isUsTradingDay(e.ymd) && e.mins >= 570 && e.mins < closeMins) {
    return { open: true, label: 'Market open', closes: zonedToUtc(e.y, e.m, e.d, Math.floor(closeMins / 60), closeMins % 60, ET) };
  }
  for (let k = 0; k < 14; k++) {
    const s = addDays(e.y, e.m, e.d, k);
    if (!isUsTradingDay(s.ymd)) continue;
    if (k === 0 && e.mins >= 570) continue;
    return { open: false, label: 'Market closed', next: zonedToUtc(s.y, s.m, s.d, 9, 30, ET) };
  }
  return { open: false, label: 'Market closed' };
}
