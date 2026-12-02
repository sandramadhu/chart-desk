// Company news for the page: which stories matter, and what kind of event each is. Shared by the page and the probe.

// what kind of event, from the headline: the first rule that matches
const KINDS = [
  ['results', 'Results', /\b(reports?|reported|posts?|announces?)\b.{0,60}\b(results|earnings|quarter|q[1-4]|fiscal)\b|\b(q[1-4]|quarter(ly)?) (results|earnings)\b|\beps\b|\bbeats?\b|\bmiss(es|ed)?\b/i],
  ['guidance', 'Guidance', /\bguidance\b|\boutlook\b|\bforecasts?\b|\b(raises|lowers|cuts|reaffirms|sets)\b.{0,40}\b(view|target|forecast|guidance|outlook)\b/i],
  ['deal', 'Deal', /\b(acquir|acquisition|merger|merge|to buy|takeover|buyout|divest|spin-?off|stake in|joint venture)/i],
  ['leader', 'Leadership', /\b(ceo|cfo|coo|chief executive|chief financial|president|chair(man|woman)?|board)\b.{0,40}\b(appoint|names?|named|resign|steps? down|depart|retire|succeed|hire)|\b(appoints?|names)\b.{0,40}\b(ceo|cfo|chief|president|director)/i],
  ['legal', 'Legal', /\b(lawsuit|sues|sued|settle(ment|s)?|probe|investigation|antitrust|ftc|doj|sec charges|subpoena|recall|fine[ds]?|regulator|ban)\b/i],
  ['capital', 'Capital', /\b(buyback|repurchase|dividend|stock split|share split|offering|convertible|notes due|debt|credit facility|private placement)\b/i],
  ['index', 'Index', /\b(s&p 500|s&p midcap|nasdaq-100|added to|join(s|ing)? the)\b.{0,30}\b(index|s&p)/i],
  ['analyst', 'Analyst', /\b(upgrade[sd]?|downgrade[sd]?|initiat(es|ed) coverage|price target|outperform|underperform|overweight|underweight|buy rating|sell rating)\b/i],
  ['product', 'Product', /\b(launch(es|ed)?|unveil(s|ed)?|introduc(es|ed)|partnership|partners with|contract|wins?|awarded|agreement|expands?|approval|approved|fda)\b/i],
];
// stories that aren't about the company: lists, movers, market wraps, option flow, "why is it up"
const NOISE = /\b(stocks? to (watch|buy)|top (gainers|losers|movers)|movers|market (wrap|update|recap)|futures|dow jones|nasdaq (rises|falls|gains)|options? (activity|flow|traders)|unusual|why (is|are|did)|what's going on|here'?s why|should you (buy|sell)|is it time|vs\.?|\d+ stocks|etf|week ahead|earnings preview|what to expect|transcript)\b/i;

/** { kind, label, rank } for a story about `symbol` (company name `name`), or null when it's noise for that stock. */
export function classify(item, symbol, name = '') {
  const h = String(item.headline || '');
  const syms = item.symbols || [];
  if (syms.length > 3) return null; // a story about many stocks: a roundup
  if (NOISE.test(h)) return null;
  const word = String(name).replace(/^the\s+/i, '').split(/[\s,.]+/)[0].toLowerCase();
  const about = (word.length >= 3 && h.toLowerCase().includes(word)) || new RegExp(`\\b${symbol}\\b`, 'i').test(h);
  if (!about) return null; // tagged with the stock, but the headline is about another company
  for (const [kind, label, re] of KINDS) if (re.test(h)) return { kind, label, rank: RANK[kind] };
  return { kind: 'other', label: '', rank: 1 };
}
const RANK = { results: 5, guidance: 5, deal: 4, leader: 4, legal: 4, capital: 3, index: 3, analyst: 2, product: 2 };

/** Near-copies of the same story (the same event from two wires): keep the first. */
export function dedupe(items) {
  const seen = [];
  const words = (h) => new Set(String(h).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 3));
  return items.filter((it) => {
    const w = words(it.headline);
    const dup = seen.some((s) => { let k = 0; for (const x of w) if (s.has(x)) k++; return k >= Math.min(w.size, s.size) * 0.7; });
    seen.push(w);
    return !dup;
  });
}
