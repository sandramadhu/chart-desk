// One-off: add the "T Notes" list (Treasury yields) to the lists kept on the relay, which every device syncs. Idempotent;
// leaves the open list as it is. Prints counts only, never list contents or keys.
const R = process.env.RELAY_URL;
const H = { 'X-Access-Key': process.env.CHARTS_ACCESS_KEY || '', 'Content-Type': 'application/json' };
const LIST = { id: 'tnotes', name: 'T Notes', codes: ['US05Y.GBOND', 'US10Y.GBOND', 'US30Y.GBOND'] };
const all = (await (await fetch(`${R}/prefs`, { headers: H })).json()).items || {};
const held = all['lists.eodhd'];
if (!held?.v?.lists?.length) { console.log('no lists on the relay yet: nothing changed'); process.exit(0); }
const v = held.v;
const before = v.lists.length;
if (v.lists.some((l) => l.id === LIST.id || l.name === LIST.name)) { console.log(`already there (${before} lists): nothing changed`); process.exit(0); }
v.lists.push(LIST);
const r = await fetch(`${R}/prefs`, { method: 'POST', headers: H, body: JSON.stringify({ items: { 'lists.eodhd': { v, t: Date.now() } } }) });
console.log(`POST /prefs: HTTP ${r.status} ${await r.text()} | lists ${before} -> ${v.lists.length}`);
const check = (await (await fetch(`${R}/prefs`, { headers: H })).json()).items['lists.eodhd'].v.lists;
console.log('T Notes on the relay now:', check.some((l) => l.id === LIST.id), '| lists', check.length);
