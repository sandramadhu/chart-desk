// Coming up: the weekly design's next names, from the engine's latest ranking, and the
// weekly screener's lists. Both come from the relay's /next (the book branch).

/**
 * The names the weekly design would buy next, best rank first: in the engine's eligible order, not held, within the
 * design's rank limit. Each carries why it would be held back, if it would: its sector already has `sectorCap`
 * holdings, or it is a pending cash takeover. (The 63-21 test needs prices; the page adds it.)
 */
export function nextInLine(data, heldTickers, { rankMax, sectorCap = 3 } = {}) {
  const book = data?.latest?.book;
  if (!book?.order) return null;
  const rows = book.rows || {};
  const prevRows = data?.prev?.book?.rows || {};
  const sectors = data?.sectors?.sectors || {};
  const design = data?.decision?.book_design || {};
  const limit = rankMax ?? design.rank_max ?? 12;
  const deals = design.deal_targets || {};
  const held = new Set(heldTickers);
  const perSector = {};
  for (const t of held) if (sectors[t]) perSector[sectors[t]] = (perSector[sectors[t]] || 0) + 1;
  const items = [];
  for (const t of book.order) {
    const r = rows[t];
    if (!r || held.has(t) || !(r.rank <= limit)) continue;
    const sector = sectors[t] || null;
    const prevRank = prevRows[t]?.rank ?? null;
    let reason = null;
    if (deals[t]) reason = `pending cash takeover (${deals[t].form || 'filing'} ${deals[t].date || ''})`.trim();
    else if (sector && (perSector[sector] || 0) >= sectorCap) reason = `${sector} already has ${perSector[sector]} holdings`;
    items.push({ ticker: t, rank: r.rank, prevRank, close: r.close, sector, reason });
  }
  return { signal: data.signal, prevSignal: data.prevSignal, rankMax: limit, sectorCap, items };
}

/** "↑2", "↓1", "new" or "" for a rank against last week's. */
export function rankMove(rank, prevRank) {
  if (prevRank == null) return 'new';
  const d = prevRank - rank;
  return d > 0 ? `↑${d}` : d < 0 ? `↓${-d}` : '';
}

/**
 * The screener's markdown (sigrunner/screener.py): its SHORTLIST and WATCH tables, read from the right, since the
 * sector holds spaces and the RS-high column can be empty.
 */
export function parseScreener(md) {
  const out = { shortlist: [], watch: [] };
  if (!md) return out;
  let part = null;
  for (const line of md.split('\n')) {
    if (/^SHORTLIST/.test(line)) { part = 'shortlist'; continue; }
    if (/^WATCH/.test(line)) { part = 'watch'; continue; }
    if (!part || !/^\s*\d+\s{2,}[A-Z]/.test(line)) continue;
    const t = line.trim().split(/\s{2,}/);
    const n = t.length;
    if (n < 11) continue;
    out[part].push({
      n: Number(t[0]), ticker: t[1].trim(), sector: t[2], price: t[3], rs: t[4], rsHi: n > 11 ? t[5] : '',
      m3: t[n - 6], m6: t[n - 5], fromHigh: t[n - 4], vs50: t[n - 3], wkVol: t[n - 2], dollarVolM: t[n - 1],
    });
  }
  return out;
}

/** The 63-21 return in percent from daily rows with `adj` (adjusted closes), as the design reads it. */
export function return63to21(rows) {
  const n = rows?.length || 0;
  if (n < 64) return NaN;
  const c = (i) => rows[i].adj || rows[i].close;
  return (c(n - 1 - 21) / c(n - 1 - 63) - 1) * 100;
}
