// Company news for the page: which stories matter, and what kind of event each is. Shared by the page and the probe.

// what kind of event, from the headline: the first rule that matches
const KINDS = [
  // a notice of the date (before the results): background, and gone once the results are out
  ['schedule', 'Date set', /\bscheduled? to (report|announce|release|host)\b|\b(to|will) (report|announce|release|host)\b.{0,80}\b(results|earnings)\b|\b(sets?|schedules?|confirms?)\b.{0,60}\b(date|conference call|webcast|call)\b|\b(earnings|results) (date|conference call|call|webcast)\b|\bconference call\b|\bearnings preview\b/i],
  ['results', 'Results', /\b(reports?|reported|posts?|announces?)\b.{0,60}\b(results|earnings|quarter|q[1-4]|fiscal)\b|\b(q[1-4]|quarter(ly)?) (results|earnings)\b|\beps\b|\bbeats?\b|\bmiss(es|ed)?\b/i],
  // the company's own forecast: "guidance", or the company raising, cutting or issuing its outlook (not "a weak price outlook")
  ['guidance', 'Guidance', /\bguidance\b|\b(raises|lowers|cuts|reaffirms|sets|issues|boosts|trims|withdraws|reiterates|updates)\b.{0,40}\b(outlook|forecasts?|view|targets?)\b/i],
  ['rating', 'Rating', /\b(upgrade[sd]?|downgrade[sd]?|initiat(es|ed)|top( \w+)? pick|conviction|outperform|underperform|overweight|underweight|(positive|negative|bullish|bearish) (stance|view|call))\b/i],
  ['target', 'Price target', /\bprice targets?\b/i],
  ['holder', 'Holders', /\b(acquires|buys|sells|purchases|trims|adds)\b.{0,20}\b[\d,]+ shares\b|\b(increases|raises|cuts|trims|exits|discloses|takes|builds|boosts|reduces|adds|lowers|grows)\b.{0,40}\b(stake|position|holding|voting rights)s?\b|\b(change in|new) (stake|position|holding|voting rights)\b|\b13[dfg]\b/i],
  ['deal', 'Deal', /\b(acquir|acquisition|merger|merge[sd]?\b|agrees? to (buy|sell|acquire)|takeover|buyout|tender offer|divest|spin-?off|joint venture)/i],
  ['insider', 'Insider', /\binsider\b|\bform 4\b|\b(director|officer|ceo|cfo|president|chair\w*)\b.{0,30}\b(buys|sells|sold|bought|discloses (stock|share) (sale|purchase))\b|\b(stock|share) (sale|purchase) in sec filing\b/i],
  // the company's own top people: its CEO, CFO, president or chair arriving or leaving (not a vice president, not a
  // former officer joining another board)
  ['leader', 'Leadership', /^(?!.*\b(former|vice president|vp|market president|regional president|division president|president of|fireside|conference|to (speak|present|participate)|fund|obligation)\b)(?=.*\b(ceo|cfo|coo|chief executive|chief financial|chief operating|president|chair(man|woman)?)\b)(?=.*\b(appoint|names?|named|resign|steps? down|depart|retire|succeed|successor|hire[sd]?\b|reinstat|return|oust|\bfire[sd]?\b|interim)).*/i],
  ['legal', 'Legal & risk', /\b(lawsuit|sues|sued|settle(ment|s)?|probe|investigation|antitrust|ftc|doj|fcc|sec charges|subpoena|recall|fine[ds]?|regulator[sy]?|ban(s|ned)?|injunction|export controls?|sanctions?|tariffs?|testify|hearing|creditwatch|rating[s]? (cut|lowered|raised)|moody'?s|s&p global ratings|data breach|breach|cyberattack|outage|hack(ed)?)\b/i],
  ['capital', 'Capital', /\b(buyback|repurchase|dividend|stock split|share split|offering|convertible|notes due|debt|credit facility|private placement)\b/i],
  ['restruct', 'Restructuring', /\b(restructur\w*|layoffs?|job cuts|cut(s|ting)? (\d[\d,]* )?jobs|workforce reduction|transformation charge|impairment|write-?downs?|plant closures?|reorgani[sz]\w*)\b/i],
  ['index', 'Index', /\b(join(s|ing)?|added to|to be added|replace[sd]?|removed from|deleted from|move[sd]? to)\b.{0,60}\b(s&p (500|midcap|smallcap)|nasdaq-100|dow jones industrial)|\b(s&p 500|nasdaq-100)\b.{0,20}\b(index )?(inclusion|addition|rebalanc)/i],
  ['product', 'Product', /\b(launch(es|ed)?|unveil(s|ed)?|introduc(es|ed)|partnership|partners with|contract|wins?|awarded|agreement|expands?|approval|approved|fda)\b/i],
];
// stories that aren't about the company: lists, movers, market wraps, option flow, "why is it up"
const NOISE = /\b(\d+x (long|short)|leveraged|daily etf|stocks? to (watch|buy)|top (gainers|losers|movers)|movers|market (wrap|update|recap)|futures|dow jones|nasdaq (rises|falls|gains)|options? (activity|flow|traders)|unusual|why (is|are|did)|what's going on|here'?s why|should you (buy|sell)|is it time|vs\.?|\d+ stocks|etf|week ahead|what to expect|transcript)\b/i;

// the other names a company's stories go by (its brands and units), beside its own
const ALSO = { GOOG: ['google', 'youtube', 'waymo', 'deepmind', 'gemini'], GOOGL: ['google', 'youtube', 'waymo', 'deepmind', 'gemini'],
  META: ['facebook', 'instagram', 'whatsapp'], 'BRK.B': ['berkshire', 'buffett'], 'BRK.A': ['berkshire', 'buffett'],
  DIS: ['disney', 'disneyland', 'disney world', 'espn', 'pixar', 'marvel studios'], C: ['citi'], BK: ['bny', 'bank of new york'], GM: ['cadillac', 'chevrolet', 'gmc'],
  CCL: ['carnival', 'princess cruises'], CMS: ['consumers energy'], ED: ['con edison', 'coned'], EXC: ['comed', 'peco', 'bge'],
  KEY: ['keybank'], TTWO: ['rockstar', 'grand theft auto'], NEE: ['florida power', 'fpl'], PEG: ['pse&g', 'pseg'],
  DHR: ['beckman', 'cepheid', 'leica'], CNC: ['fidelis', 'wellcare'], ELV: ['anthem'], JNJ: ['j&j', 'janssen'],
  AMZN: ['aws', 'whole foods'], MSFT: ['azure', 'linkedin', 'xbox', 'openai'], AAPL: ['iphone'], L: ['loews'], ROP: ['roper'], COO: ['coopersurgical', 'coopervision'] };
const esc = (x) => x.replace(/[.*+?^${}()|[\]\\&]/g, (c) => (c === '&' ? '&' : '\\' + c));
const wordRe = (w) => new RegExp(`(^|[^a-z0-9])${esc(w)}($|[^a-z0-9])`, 'i');
/** The same company under another share class: Alpaca files Alphabet's news under GOOG, for one. */
export const SIBLINGS = { GOOGL: ['GOOG'], GOOG: ['GOOGL'], 'BRK.B': ['BRK.A'], 'BRK.A': ['BRK.B'], FOXA: ['FOX'], FOX: ['FOXA'], NWSA: ['NWS'], NWS: ['NWSA'], UAA: ['UA'], UA: ['UAA'] };

/** { kind, label, rank } for a story about `symbol` (company name `name`), or null when it's noise for that stock. */
export function classify(item, symbol, name = '') {
  const h = String(item.headline || '');
  const syms = item.symbols || [];
  if (syms.length > 3) return null; // a story about many stocks: a roundup
  if (NOISE.test(h)) return null;
  const word = String(name).replace(/^the\s+/i, '').split(/[\s,.]+/)[0].toLowerCase();
  const lower = h.toLowerCase();
  // the headline names the company (its name's first word, a brand, or the ticker); with no name known yet, a story
  // tagged with this stock alone
  // whole words: GEN (Gen Digital) is not "Generation", MRVL (Marvell) is not "Marvel"
  const about = (word.length >= 2 ? wordRe(word).test(lower) : syms.length <= 1)
    || (ALSO[symbol] || []).some((w) => wordRe(w).test(lower)) || new RegExp(`\\b${symbol.replace('.', '\\.')}\\b`, 'i').test(h);
  if (!about) return null; // tagged with the stock, but the headline is about another company
  for (const [kind, label, re] of KINDS) if (re.test(h)) return { kind, label, rank: RANK[kind] };
  return { kind: 'other', label: '', rank: 1 };
}
// 5 and 4: events that change the story; 3: worth knowing; 2 and 1: background (shown under "All")
const RANK = { restruct: 4, holder: 1, schedule: 1, results: 5, guidance: 5, deal: 4, leader: 4, legal: 4, capital: 3, index: 3, rating: 3, product: 2, insider: 2, target: 1 };

/** A notice of the results date is old news once the results are out: dropped when a results story follows it. */
export function dropSuperseded(items) {
  return items.filter((x) => x.kind !== 'schedule' || !items.some((y) => y.code === x.code && (y.kind === 'results' || y.kind === 'guidance') && y.t >= x.t && y.t - x.t < 21 * 86400));
}

/** Near-copies of the same story about the same stock within a day (the same event twice): keep the first. */
export function dedupe(items) {
  const seen = [];
  const words = (h) => new Set(String(h).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 3));
  return items.filter((it) => {
    const w = words(it.headline);
    const t = Date.parse(it.created_at || 0);
    const dup = seen.some((s) => s.sym === it.sym && Math.abs(s.t - t) < 86400e3 && (() => { let k = 0; for (const x of w) if (s.w.has(x)) k++; return k >= Math.max(w.size, s.w.size) * 0.8; })());
    seen.push({ w, sym: it.sym, t });
    return !dup;
  });
}
