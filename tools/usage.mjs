// Prints the relay's Cloudflare usage for the last 7 days (counts only), from Cloudflare's GraphQL analytics.
// Run by .github/workflows/usage.yml. Needs CLOUDFLARE_API_TOKEN (with analytics read) and CLOUDFLARE_ACCOUNT_ID.
const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: acct } = process.env;
const until = new Date();
const since = new Date(until - 7 * 86400e3);
const day = (d) => d.toISOString().slice(0, 10);
async function gql(query, variables) {
  const r = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables }),
  });
  const j = await r.json();
  if (j.errors?.length) return { error: j.errors.map((e) => e.message).join('; ') };
  return j.data?.viewer?.accounts?.[0] || {};
}
const v = { acct, since: since.toISOString(), until: until.toISOString(), sinceDate: day(since), untilDate: day(until) };
const w = await gql(`query($acct: String!, $since: Time!, $until: Time!) { viewer { accounts(filter: {accountTag: $acct}) {
  workersInvocationsAdaptive(limit: 1000, filter: {datetime_geq: $since, datetime_leq: $until}) {
    sum { requests errors subrequests } quantiles { cpuTimeP50 cpuTimeP99 } dimensions { date scriptName } } } } }`, v);
if (w.error) console.log('Workers:', w.error);
else {
  const byDay = {};
  for (const r of w.workersInvocationsAdaptive || []) {
    const d = (byDay[r.dimensions.date] ||= { requests: 0, errors: 0, subrequests: 0, p99: 0 });
    d.requests += r.sum.requests; d.errors += r.sum.errors; d.subrequests += r.sum.subrequests; d.p99 = Math.max(d.p99, r.quantiles.cpuTimeP99);
  }
  console.log('Workers (all scripts) by UTC day: requests, errors, subrequests, CPU p99 (microseconds)');
  for (const [d, x] of Object.entries(byDay).sort()) console.log(`  ${d}: ${x.requests} requests, ${x.errors} errors, ${x.subrequests} subrequests, CPU p99 ${Math.round(x.p99)} us`);
}
const o = await gql(`query($acct: String!, $sinceDate: Date!, $untilDate: Date!) { viewer { accounts(filter: {accountTag: $acct}) {
  durableObjectsInvocationsAdaptiveGroups(limit: 1000, filter: {date_geq: $sinceDate, date_leq: $untilDate}) { sum { requests } dimensions { date } }
  durableObjectsPeriodicGroups(limit: 1000, filter: {date_geq: $sinceDate, date_leq: $untilDate}) { sum { activeTime cpuTime storageReadUnits storageWriteUnits } dimensions { date } } } } }`, v);
if (o.error) console.log('Durable Objects:', o.error);
else {
  const byDay = {};
  for (const r of o.durableObjectsInvocationsAdaptiveGroups || []) (byDay[r.dimensions.date] ||= {}).requests = ((byDay[r.dimensions.date].requests) || 0) + r.sum.requests;
  for (const r of o.durableObjectsPeriodicGroups || []) {
    const d = (byDay[r.dimensions.date] ||= {});
    d.active = (d.active || 0) + r.sum.activeTime; d.reads = (d.reads || 0) + r.sum.storageReadUnits; d.writes = (d.writes || 0) + r.sum.storageWriteUnits;
  }
  console.log('Durable Objects by UTC day: requests, active time (s), GB-s at 128 MB, storage read/write units');
  for (const [d, x] of Object.entries(byDay).sort()) {
    const s = (x.active || 0) / 1e6;
    console.log(`  ${d}: ${x.requests || 0} requests, active ${Math.round(s)} s (${Math.round(s * 0.125)} GB-s), reads ${x.reads || 0}, writes ${x.writes || 0}`);
  }
}
