// Field shapes of the free yield sources (public market data only).
const UA = { 'User-Agent': 'Mozilla/5.0 (chart-desk probe)' };
let r = await fetch('https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=US5Y%7CUS10Y%7CUS30Y&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json', { headers: UA });
const q = (await r.json()).FormattedQuoteResult.FormattedQuote[0];
console.log('CNBC US5Y', JSON.stringify(Object.fromEntries(Object.entries(q).filter(([k, v]) => typeof v !== 'object'))));
r = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/%5EFVX?interval=1d&period1=' + Math.floor(Date.now() / 1000 - 10 * 86400) + '&period2=' + Math.floor(Date.now() / 1000), { headers: UA });
const y = (await r.json()).chart.result[0];
console.log('Yahoo meta', JSON.stringify(Object.fromEntries(Object.entries(y.meta).filter(([k]) => !/tradingPeriods|validRanges/.test(k)))));
console.log('Yahoo ts', JSON.stringify(y.timestamp), JSON.stringify(y.indicators.quote[0]));
