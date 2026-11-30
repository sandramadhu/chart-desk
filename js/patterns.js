// Chart patterns on daily and weekly bars, shown on demand: bases with their pivot (buy point), and tightness
// (inside bars, tight closes, volume dry-up, three weeks tight). Rules of thumb in the IBD / Minervini tradition,
// kept simple and explainable rather than exhaustive.

const zig = (bars, from, to, th) => {
  // swing highs and lows inside a base: a move of at least `th` (a fraction) turns the swing
  const pts = [];
  let dir = 0;
  let hi = from;
  let lo = from;
  for (let i = from + 1; i <= to; i++) {
    if (bars[i].high > bars[hi].high) hi = i;
    if (bars[i].low < bars[lo].low) lo = i;
    if (dir >= 0 && bars[i].low <= bars[hi].high * (1 - th)) { pts.push({ i: hi, p: bars[hi].high, k: 'H' }); dir = -1; lo = i; }
    else if (dir <= 0 && bars[i].high >= bars[lo].low * (1 + th)) { pts.push({ i: lo, p: bars[lo].low, k: 'L' }); dir = 1; hi = i; }
  }
  return pts;
};

/**
 * Bases: from a swing high reached after an advance (25% or more over the 3 months before), until a close above that
 * high (the breakout) or still forming. At least 5 weeks long, 5% to 50% deep. Flat (15% deep or less), Cup (a low in
 * the middle and the right side back near the high), Cup w/ handle (then a shallow pullback in the upper half), or
 * Base. The pivot is the high (the handle's high for a cup with a handle). VCP: the pullbacks inside shrink each time.
 */
export function findBases(bars, tf) {
  const W = tf === 'W';
  if (tf !== 'D' && !W) return [];
  const minLen = W ? 5 : 25;
  const maxLen = W ? 65 : 325;
  const L = W ? 3 : 10;
  const upLen = W ? 13 : 63;
  const n = bars.length;
  const out = [];
  let s = upLen;
  while (s < n - minLen) {
    let swing = true;
    for (let k = Math.max(0, s - L); k <= Math.min(n - 1, s + L); k++) if (k !== s && bars[k].high > bars[s].high) { swing = false; break; }
    let priorLow = Infinity;
    if (swing) for (let k = s - upLen; k < s; k++) priorLow = Math.min(priorLow, bars[k].low);
    if (!swing || !(bars[s].high >= priorLow * 1.25)) { s++; continue; }
    const top = bars[s].high;
    let b = s + 1;
    let low = Infinity;
    let lowAt = s;
    while (b < n && b - s <= maxLen && bars[b].close <= top) {
      if (bars[b].low < low) { low = bars[b].low; lowAt = b; }
      b++;
    }
    const broke = b < n && bars[b].close > top;
    const forming = b === n;
    const len = b - s;
    const depth = (top - low) / top;
    if ((broke || forming) && len >= minLen && depth >= 0.05 && depth <= 0.5) {
      const e = broke ? b : n - 1;
      let type = 'Base';
      let pivot = top;
      let pivotAt = s;
      if (depth <= 0.15) type = 'Flat';
      else {
        const mid = (lowAt - s) / Math.max(1, e - s);
        let rm = Math.floor(s + 0.6 * (e - s));
        for (let k = rm; k < e; k++) if (bars[k].high > bars[rm].high) rm = k;
        if (mid >= 0.25 && mid <= 0.75 && bars[rm].high >= top * 0.88) {
          type = 'Cup';
          // a handle: after the right side's high, a pullback of 15% or less that stays in the upper half
          let hl = Infinity;
          for (let k = rm + 1; k < e; k++) hl = Math.min(hl, bars[k].low);
          if (e - rm >= (W ? 1 : 5) && hl < Infinity && (bars[rm].high - hl) / bars[rm].high <= 0.15 && hl >= (top + low) / 2) {
            type = 'Cup w/ handle';
            pivot = bars[rm].high;
            pivotAt = rm;
          }
        }
      }
      // volatility contraction: the declines from each swing high, in order
      const sw = zig(bars, s, e, W ? 0.06 : 0.04);
      const drops = [];
      for (let k = 0; k + 1 < sw.length; k++) if (sw[k].k === 'H' && sw[k + 1].k === 'L') drops.push(((sw[k].p - sw[k + 1].p) / sw[k].p) * 100);
      const vcp = drops.length >= 2 && drops.every((d, k) => k === 0 || d < drops[k - 1] * 0.9);
      out.push({ s, e, broke, top, low, lowAt, depth: depth * 100, weeks: W ? len : Math.round(len / 5), type, pivot, pivotAt, vcp, drops });
      s = broke ? b + 1 : n;
      continue;
    }
    s++;
  }
  return out.slice(-6);
}

/**
 * Tightness. Daily: inside days, 'Tight' where 5 closes sit within 1.5% of each other (once per run), 'VDU' where
 * volume is under 40% of its 50-day average. Weekly: '3WT' (three weekly closes within 1.5% of each other, once per
 * run) and inside weeks. [{ i, kind: 'inside' | 'tight' | 'vdu' | '3wt' }]
 */
export function findTight(bars, tf, volAvg) {
  const W = tf === 'W';
  if (tf !== 'D' && !W) return [];
  const out = [];
  let inRun = false;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    const p = bars[i - 1];
    if (b.high <= p.high && b.low >= p.low) out.push({ i, kind: 'inside' });
    if (W) {
      const ok = i >= 2 && [0, 1].every((k) => Math.abs(bars[i - k].close / bars[i - k - 1].close - 1) <= 0.015);
      if (ok && !inRun) out.push({ i, kind: '3wt' });
      inRun = ok;
    } else {
      let ok = false;
      if (i >= 4) {
        const c = bars.slice(i - 4, i + 1).map((x) => x.close);
        ok = (Math.max(...c) - Math.min(...c)) / Math.min(...c) <= 0.015;
      }
      if (ok && !inRun) out.push({ i, kind: 'tight' });
      inRun = ok;
      if (volAvg?.[i] > 0 && b.volume > 0 && b.volume <= 0.4 * volAvg[i]) out.push({ i, kind: 'vdu' });
    }
  }
  return out;
}
