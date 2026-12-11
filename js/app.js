import { store } from './store.js';
import { TIMEFRAMES, SampleProvider, EodhdProvider, ticker, normalizeCode } from './data.js';
import { buildBars, sma, atr, tzOffset, localTz, splitAdjusted } from './bars.js';
import { marketKind, marketStatus, isUsTradingDay, isEarlyClose } from './market.js';
import { Drawings, COLOR_KEYS, withAlpha } from './drawings.js';
import { icon, hydrateIcons } from './icons.js';
import { LiveFeed } from './live.js';
import { parseBooks, holdingsOf, fillsOf, codeOf, tickerOf, weeklyExit, STOP_DESIGNS } from './book.js';
import { nextInLine, rankMove, parseScreener, return63to21 } from './next.js';
import { pastReports, growth } from './results.js';
import { classify, dedupe, dropSuperseded, SIBLINGS } from './news.js';
import { replay, combine, stats } from './portfolio.js';
import { findBases, findTight } from './patterns.js';
import { startSync, syncState } from './sync.js';
import { initMobile } from './mobile.js';

const LC = window.LightweightCharts;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const MINUS = '−';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ---------------------------------------------------------------- settings
const DEFAULTS = {
  source: 'sample', relayUrl: '', accessKey: '', tz: 'local', adj: true, theme: 'auto', tf: 'D',
  maWeeks: [10, 40], volMa: 50, volHigh: 1.5, volLow: 0.5, volLabels: true, rs: true, rsMode: 'both', look: 'classic', accent: 'blue', panel: true, live: true,
  compare: false, extHours: true, bookLines: true, breakouts: true, showBases: false, showTight: false, perfMode: 'price', hollow: true, panelW: 344,
};
const saved = store.get('settings', {});
const settings = { ...DEFAULTS, ...saved };
TIMEFRAMES['15m'].rth = settings.extHours === false; // the 15-minute chart: the regular session only, when Ext is off
delete settings.ma1; // the old per-bar averages (EMA 20 / SMA 50): replaced by averages in weeks
delete settings.ma2;
if (!Array.isArray(settings.maWeeks) || settings.maWeeks.length !== 2) settings.maWeeks = [...DEFAULTS.maWeeks];
if (!settings.volV2) { settings.volMa = 50; settings.volV2 = true; }
if (!settings.rsBothV1) { settings.rsMode = 'both'; settings.rsBothV1 = true; }
if (!settings.rsColV1) { if (!settings.panelW || settings.panelW === 316) settings.panelW = 344; settings.rsColV1 = true; }
const saveSettings = () => store.set('settings', settings);

// Names for the starter lists, so they read well before any search has run.
const KNOWN = {
  'SPY.US': ['SPDR S&P 500 ETF Trust', 'ETF'], 'QQQ.US': ['Invesco QQQ Trust', 'ETF'],
  'IWM.US': ['iShares Russell 2000 ETF', 'ETF'], 'DIA.US': ['SPDR Dow Jones Industrial Average ETF', 'ETF'],
  'AAPL.US': ['Apple Inc', 'Common Stock'], 'MSFT.US': ['Microsoft Corporation', 'Common Stock'],
  'NVDA.US': ['NVIDIA Corporation', 'Common Stock'], 'AMZN.US': ['Amazon.com Inc', 'Common Stock'],
  'GLD.US': ['SPDR Gold Shares', 'ETF'], 'TLT.US': ['iShares 20+ Year Treasury Bond ETF', 'ETF'],
  'USO.US': ['United States Oil Fund', 'ETF'], 'EURUSD.FOREX': ['Euro / US Dollar', 'Currency'],
  'USDJPY.FOREX': ['US Dollar / Japanese Yen', 'Currency'], 'BTC-USD.CC': ['Bitcoin / US Dollar', 'Crypto'],
  // Treasury yields: the relay serves them (CNBC, Yahoo, FRED), as EODHD's plan has only their previous close
  'US05Y.GBOND': ['US 5-Year Treasury Yield', 'Bond yield'], 'US10Y.GBOND': ['US 10-Year Treasury Yield', 'Bond yield'],
  'US30Y.GBOND': ['US 30-Year Treasury Yield', 'Bond yield'],
};
const BOND_CODES = ['US05Y.GBOND', 'US10Y.GBOND', 'US30Y.GBOND'];
/** Days run on New York time for US stocks and Treasury yields; on UTC for currencies and crypto. */
const etKind = (kind) => kind === 'us' || kind === 'bond';

const state = {
  provider: null, code: null, tf: 'W', bars: [], daily: null, maHidden: [false, false],
  meta: store.get('meta', {}), quotes: new Map(), lastVol: new Map(), lists: null, sort: { key: null, dir: -1 },
  range: null, loadSeq: 0, detailSeq: 0, srcError: null, quoteAt: null,
  live: null, liveAt: new Map(), curRows: null, curDaily: null, hovering: false, hasVol: false,
  book: null, bookLists: [], bookError: null, next: null, nextLists: [], earnings: new Map(), earningsPast: new Map(), indexLists: [], indexMeta: {}, visibleCodes: [], results: new Map(), benchRows: null, benchDailyRaw: null, benchDaily: null, cmpBars: null,
};

// ---------------------------------------------------------------- formatting
const tzName = () => (settings.tz === 'local' ? localTz() : settings.tz);
function metaOf(code) {
  const m = state.meta[code] || state.indexMeta[code] || state.providerMeta?.[code];
  if (m && !(KNOWN[code] && code.endsWith('.GBOND'))) return m;
  const k = KNOWN[code];
  return { code, name: k ? k[0] : ticker(code), exchange: code.split('.').pop(), type: k ? k[1] : '', currency: code.startsWith('USDJPY') ? 'JPY' : 'USD' };
}
function precisionOf(code, price) {
  const kind = marketKind(metaOf(code));
  if (kind === 'fx') return price >= 20 ? 3 : 5;
  if (kind === 'bond') return 3; // a yield, in percent
  if (Math.abs(price) < 1) return 4;
  return 2;
}
const numFmts = new Map(); // one formatter per precision (making one each call was the costliest part of a redraw)
const fmtNum = (v, p) => {
  if (!Number.isFinite(v)) return '—';
  let f = numFmts.get(p);
  if (!f) { f = new Intl.NumberFormat('en-US', { minimumFractionDigits: p, maximumFractionDigits: p }); numFmts.set(p, f); }
  return f.format(v);
};
const fmtSigned = (v, p) => (Number.isFinite(v) ? (v > 0 ? '+' : v < 0 ? MINUS : '') + fmtNum(Math.abs(v), p) : '—');
const fmtPct = (v) => (Number.isFinite(v) ? (v > 0 ? '+' : v < 0 ? MINUS : '') + Math.abs(v).toFixed(2) + '%' : '—');
function fmtVol(v) {
  if (!Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (a >= 1e3) return (v / 1e3).toFixed(2) + 'K';
  return String(Math.round(v));
}
const dirClass = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '');
const fmtPrice = (v) => fmtNum(v, precisionOf(state.code || '', v));

const whenFmts = new Map();
function fmtWhen(t, { withTime = true, tz = null } = {}) {
  const zone = tz || (withTime ? tzName() : 'UTC');
  const key = zone + '|' + withTime;
  let f = whenFmts.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, weekday: 'short', month: 'short', day: 'numeric',
      ...(withTime ? { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' } : {}),
    });
    whenFmts.set(key, f);
  }
  const p = {};
  for (const x of f.formatToParts(new Date(t * 1000))) p[x.type] = x.value;
  const date = `${p.weekday} ${p.month} ${p.day}`;
  return withTime ? `${date}, ${p.hour}:${p.minute} ${String(p.dayPeriod).toLowerCase()} ${p.timeZoneName}` : date;
}
function hue(code) {
  let h = 0;
  for (const c of ticker(code)) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}
const avatar = (code) => code.endsWith('.GBOND') ? '<span class="av av-flag" aria-hidden="true">\u{1F1FA}\u{1F1F8}</span>' : `<span class="av" style="--h:${hue(code)}">${esc(ticker(code).replace(/[^A-Z0-9]/gi, '').slice(0, 1))}</span>`;

// ---------------------------------------------------------------- theme
let TH = {};
function readTheme() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n) => cs.getPropertyValue(n).trim();
  TH = {
    surface: v('--surface'), text: v('--text'), muted: v('--muted'), faint: v('--faint'), line: v('--line'),
    lineStrong: v('--line-strong'), grid: v('--grid'), crosshair: v('--crosshair'), accent: v('--accent'),
    up: v('--up'), down: v('--down'), amber: v('--amber'), onAccent: v('--on-accent'), ma1: v('--ma1'),
    ma2: v('--ma2'), volma: v('--volma'), bench: v('--bench'), fontNum: v('--font-num') || 'monospace',
    own: v('--own') || v('--amber'), onOwn: v('--on-own') || v('--on-accent'),
    shadePre: v('--shade-pre') || 'rgba(236, 160, 50, .09)', shadePost: v('--shade-post') || 'rgba(70, 120, 230, .07)', shadeNight: v('--shade-night') || 'rgba(95, 80, 210, .11)',
  };
  TH.muted2 = TH.muted;
  return TH;
}
/** The Studio look: quiet, the chart first; details slide in on demand; events on one strip under the candles. */
const studio = () => settings.look === 'studio';
const crossLabel = () => (studio() ? TH.lineStrong : TH.text);
const priceMargins = () => (studio() ? { top: 0.26, bottom: 0.12 } : { top: 0.16, bottom: 0.06 });
function toggleDetails(on = !$('#app').classList.contains('dt-open')) {
  on = !!on && studio() && !isPhone();
  $('#app').classList.toggle('dt-open', on);
  $('#dtBtn').setAttribute('aria-pressed', String(on));
  if (on) renderDetails();
}
function applyThemeSetting() {
  const root = document.documentElement;
  if (settings.theme === 'auto') delete root.dataset.theme;
  else root.dataset.theme = settings.theme;
  // the look (Classic, Midnight, Paper) and the accent colour, on top of light / dark
  if (settings.look && settings.look !== 'classic') root.dataset.look = settings.look; else delete root.dataset.look;
  $('#dtBtn').hidden = !studio();
  $('#newsBtn').hidden = !studio();
  if (!studio()) toggleDetails(false);
  if (settings.accent && settings.accent !== 'blue') root.dataset.accent = settings.accent; else delete root.dataset.accent;
  $('#themeBtn').innerHTML = icon(settings.theme === 'dark' ? 'moon' : settings.theme === 'light' ? 'sun' : 'auto');
  $('#themeBtn').title = `Theme: ${settings.theme === 'auto' ? 'match system' : settings.theme}`;
}

// ---------------------------------------------------------------- chart
let chart, candles, vol, ma1, ma2, volMa, cmp, markers, volMarks, boMarks, patMarks, rsLine, rsMarks, drawings;
function createChart() {
  readTheme();
  const host = $('#chart');
  chart = LC.createChart(host, {
    autoSize: true,
    layout: {
      background: { type: LC.ColorType.Solid, color: TH.surface }, textColor: TH.muted, fontSize: 12,
      fontFamily: TH.fontNum, attributionLogo: !studio(),
      panes: { separatorColor: TH.line, separatorHoverColor: withAlpha(TH.accent, 0.25), enableResize: true },
    },
    grid: { vertLines: { color: TH.grid }, horzLines: { color: TH.grid } },
    crosshair: {
      mode: LC.CrosshairMode.Normal,
      vertLine: { color: TH.crosshair, labelBackgroundColor: crossLabel(), style: LC.LineStyle.Dashed },
      horzLine: { color: TH.crosshair, labelBackgroundColor: crossLabel(), style: LC.LineStyle.Dashed },
    },
    rightPriceScale: { borderVisible: false, scaleMargins: priceMargins() },
    timeScale: { borderVisible: false, rightOffset: 6, barSpacing: 7, minBarSpacing: 0.5 },
    kineticScroll: { mouse: false, touch: true },
  });
  candles = chart.addSeries(LC.CandlestickSeries, {
    ...candleColors(),
    priceLineStyle: LC.LineStyle.Dotted,
  }, 0);
  const lineOpts = { lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
  ma1 = chart.addSeries(LC.LineSeries, { ...lineOpts, color: TH.ma1 }, 0);
  ma2 = chart.addSeries(LC.LineSeries, { ...lineOpts, color: TH.ma2 }, 0);
  vol = chart.addSeries(LC.HistogramSeries, { priceFormat: { type: 'volume' }, priceLineVisible: false, lastValueVisible: true }, 1);
  volMa = chart.addSeries(LC.LineSeries, { ...lineOpts, lineWidth: 1.5, color: TH.volma, priceFormat: { type: 'volume' } }, 1);
  cmp = chart.addSeries(LC.LineSeries, { ...lineOpts, lineWidth: 2, color: TH.bench }, 0);
  markers = LC.createSeriesMarkers ? LC.createSeriesMarkers(candles, []) : null;
  boMarks = LC.createSeriesMarkers ? LC.createSeriesMarkers(candles, []) : null;
  patMarks = LC.createSeriesMarkers ? LC.createSeriesMarkers(candles, []) : null;
  volMarks = LC.createSeriesMarkers ? LC.createSeriesMarkers(vol, []) : null;
  candles.attachPrimitive(earningsMarks);
  sessionShade.attach([candles, vol]);
  let cmpFrame = 0;
  chart.timeScale().subscribeVisibleLogicalRangeChange((r) => {
    // scrolled back to the start of the 6 years loaded: fetch the rest
    if (r && r.from < 3 && TIMEFRAMES[state.tf].src === 'd' && state.bars.length && !wantsFull(state.code)) loadFullHistory();
    if (!cmpFrame) cmpFrame = requestAnimationFrame(() => {
      cmpFrame = 0;
      updateCompareLegend();
      // zooming changes how many volume labels fit
      const sp = chart.timeScale().options().barSpacing;
      if (state.volTimes && Math.abs(sp - volSpacing) / volSpacing > 0.15) drawVolumeMarks(state.volTimes);
    });
  });
  vol.priceScale().applyOptions({ scaleMargins: { top: 0.34, bottom: 0 } });
  sizePanes();

  drawings = new Drawings({
    chart, series: candles, host, getBars: () => state.bars, theme: () => TH, fmtPrice, fmtVol,
    onSelect: renderSelBar, onMode: renderTools, onChange: () => { $('#undoBtn').disabled = !drawings.canUndo(); renderTools(); },
  });

  chart.subscribeCrosshairMove((p) => {
    state.hovering = !!p.point;
    renderLineTip(p);
    if (!renderEarnTip(p)) renderFillTip(p);
    updateLegend(p);
  });
  if (location.hostname === 'localhost') window.chartDesk = { state, chart, candles, earningsMarks, drawings, onTrade, get volMarks() { return volMarks; } }; // for local testing only
  let sizeRaf = 0;
  new ResizeObserver(() => {
    clearTimeout(sizeRaf);
    // after the chart has taken its new size (it scales the panes proportionally first)
    sizeRaf = setTimeout(() => { if (Math.abs(host.clientHeight - paneH) > 1) sizePanes(); else fitLegend(); }, 60);
    positionVolLegend();
    if (state.resetPending && host.clientWidth) requestAnimationFrame(() => { if (state.resetPending) resetChart(); });
    // the chart changed width before you touched it (the page still laying out): open on the set view again
    else if (state.viewAuto && state.bars.length && host.clientWidth !== viewW) { viewW = host.clientWidth; requestAnimationFrame(() => { if (state.viewAuto) applyVisibleRange(); }); }
  }).observe(host);
  // a drag, scroll or pinch on the chart: the view is yours from then on
  for (const ev of ['pointerdown', 'wheel', 'touchstart']) host.addEventListener(ev, () => { state.viewAuto = false; }, { passive: true, capture: true });
}
let viewW = 0; // the chart's width when the view was last set
const isPhone = () => window.matchMedia('(max-width: 640px)').matches;
let paneH = 0; // the chart's height when the panes were last sized
function sizePanes() {
  const hostH = $('#chart').clientHeight;
  if (hostH < 150) { paneH = 0; return; } // hidden (the phone's other tabs): size them once it's on screen
  paneH = hostH;
  try {
    const panes = chart.panes();
    const h = hostH;
    // on a phone the price chart gets most of the height: slim volume and RS panes
    // [min px, max px, share of the chart]: slim on a phone; on a desktop the volume gets real room
    const [v, r] = isPhone() ? [[52, 80, 0.12], [44, 64, 0.09]] : [[110, 260, 0.24], [70, 140, 0.13]];
    const vh = Math.round(Math.max(v[0], Math.min(v[1], h * v[2])));
    const rh = panes[2] ? Math.round(Math.max(r[0], Math.min(r[1], h * r[2]))) : 0;
    // the library shares the height by weight: set all three together, in pixels, so none rescales the others
    if (panes[0].setStretchFactor && panes[1]) {
      panes[0].setStretchFactor(Math.max(100, h - vh - rh));
      panes[1].setStretchFactor(vh);
      if (panes[2]) panes[2].setStretchFactor(rh);
    } else {
      if (panes[1]) panes[1].setHeight(vh);
      if (panes[2]) panes[2].setHeight(rh);
    }
    // the bars fill the pane, less room above for labels (a phone shows none; Studio only HV)
    vol.priceScale().applyOptions({ scaleMargins: { top: isPhone() ? 0.12 : studio() ? 0.16 : 0.3, bottom: 0 } });
  } catch { /* pane API unavailable */ }
  positionVolLegend();
  fitLegend();
}
/**
 * Keep the candles clear of the legend: the room above them follows the legend's real height (the price, the story
 * line, wrapped on a phone), rather than a fixed share of the pane.
 */
let legendTop = 0;
function fitLegend() {
  try {
    const ph = chart.panes()[0].getHeight();
    const lg = $('.legend');
    if (!(ph > 100) || !lg) return;
    const base = priceMargins();
    const need = (lg.getBoundingClientRect().height + 14) / ph;
    const top = Math.min(0.5, Math.max(base.top, need));
    if (Math.abs(top - legendTop) < 0.01) return;
    legendTop = top;
    chart.priceScale('right').applyOptions({ scaleMargins: { top, bottom: base.bottom } });
  } catch { /* not laid out yet */ }
}
function positionVolLegend() {
  try {
    const top = chart.panes()[0].getHeight();
    $('#volLegend').style.top = `${top + 6}px`;
    const panes = chart.panes();
    if (panes[2]) $('#rsLegend').style.top = `${top + panes[1].getHeight() + 2 + 6}px`;
    $('#selBar').style.top = `${Math.max(64, top - 50)}px`;
  } catch { /* not laid out yet */ }
}
function themeChart() {
  readTheme();
  chart.applyOptions({
    layout: { background: { type: LC.ColorType.Solid, color: TH.surface }, textColor: TH.muted, fontFamily: TH.fontNum, attributionLogo: !studio(),
      panes: { separatorColor: TH.line, separatorHoverColor: withAlpha(TH.accent, 0.25) } },
    grid: { vertLines: { color: TH.grid }, horzLines: { color: TH.grid } },
    crosshair: { vertLine: { color: TH.crosshair, labelBackgroundColor: crossLabel() }, horzLine: { color: TH.crosshair, labelBackgroundColor: crossLabel() } },
  });
  candles.applyOptions(candleColors());
  legendTop = 0;
  fitLegend();
  storyKey = '';
  syncRsShade(null);
  ma1.applyOptions({ color: TH.ma1 });
  ma2.applyOptions({ color: TH.ma2 });
  volMa.applyOptions({ color: TH.volma });
  if (rsLine && rsKind === 'line') rsLine.applyOptions({ color: TH.accent });
  cmp.applyOptions({ color: TH.bench });
  renderBookOverlay();
  setBars(state.bars, { keepRange: true });
}

/**
 * The two averages, defined in weeks (10 and 40 by default): on weekly bars an SMA of that many weeks; on daily bars
 * the same span in sessions (5 a week, 7 for crypto); on monthly and intraday bars the weekly average itself, held
 * through each week (from the daily rows, so it needs them loaded).
 */
function maMode() {
  const tf = state.tf;
  if (tf === 'W') return 'weeks';
  if (tf === 'D') return 'days';
  return 'weekly-line';
}
const perWeek = () => (marketKind(metaOf(state.code)) === 'crypto' ? 7 : 5);
function maLabel(j) {
  const w = settings.maWeeks[j];
  return maMode() === 'days' ? `SMA ${w * perWeek()} (${w}W)` : `SMA ${w}W`;
}
function computeMAs(bars) {
  const mode = maMode();
  const closes = bars.map((b) => b.close);
  if (mode === 'weeks') return settings.maWeeks.map((w) => sma(closes, w));
  if (mode === 'days') return settings.maWeeks.map((w) => sma(closes, w * perWeek()));
  if (!state.curDaily?.length) return [[], []];
  const weeks = buildBars(state.curDaily, TIMEFRAMES.W, { kind: marketKind(metaOf(state.code)), adjusted: settings.adj });
  const wCloses = weeks.map((b) => b.close);
  return settings.maWeeks.map((w) => {
    const wv = sma(wCloses, w);
    const out = new Array(bars.length).fill(null);
    let k = -1;
    for (let i = 0; i < bars.length; i++) {
      // the latest week that starts before this bar ends (the next bar's start)
      const end = i + 1 < bars.length ? bars[i + 1].time : Infinity;
      while (k + 1 < weeks.length && weeks[k + 1].time < end) k++;
      out[i] = k >= 0 ? wv[k] : null;
    }
    return out;
  });
}
function drawMAs(times) {
  state.maVals = computeMAs(state.bars);
  const none = !!TIMEFRAMES[state.tf].intraday; // the 15-minute chart: candles alone
  [ma1, ma2].forEach((series, j) => {
    const vals = state.maVals[j];
    series.setData(none || state.maHidden[j] ? [] : state.bars.map((b, i) => (vals[i] == null ? { time: times[i] } : { time: times[i], value: vals[i] })));
  });
}
function setBars(bars, { keepRange = false } = {}) {
  state.bars = bars;
  const tf = TIMEFRAMES[state.tf];
  const tz = tzName();
  const shift = tf.intraday ? (t) => t + tzOffset(t, tz) : (t) => t;
  const times = bars.map((b) => shift(b.time));
  const volUp = withAlpha(TH.up, 0.45);
  const volDown = withAlpha(TH.down, 0.45);
  candles.setData(bars.map((b, i) => ({ time: times[i], open: b.open, high: b.high, low: b.low, close: b.close })));
  const hasVol = bars.some((b) => b.volume > 0);
  state.hasVol = hasVol;
  const vma = sma(bars.map((b) => b.volume), settings.volMa);
  state.volKinds = bars.map((b, i) => volumeKind(bars, i, vma));
  vol.setData(hasVol ? bars.map((b, i) => ({ time: times[i], value: b.volume, color: volumeColor(b, state.volKinds[i]) })) : []);
  drawVolumeMarks(times, vma);
  drawBreakouts(times, vma);
  drawPatterns(times, vma);
  volMa.setData(hasVol ? bars.map((b, i) => (vma[i] == null ? { time: times[i] } : { time: times[i], value: vma[i] })) : []);
  drawMAs(times);
  state.volMaVals = vma;
  const last = bars[bars.length - 1];
  const p = last ? precisionOf(state.code, last.close) : 2;
  candles.applyOptions({ priceFormat: { type: 'price', precision: p, minMove: 1 / 10 ** p } });
  ma1.applyOptions({ priceFormat: { type: 'price', precision: p, minMove: 1 / 10 ** p } });
  ma2.applyOptions({ priceFormat: { type: 'price', precision: p, minMove: 1 / 10 ** p } });
  chart.applyOptions({ timeScale: { timeVisible: !!tf.intraday, secondsVisible: false } });
  // the 15-minute chart: pre-market and after hours shaded; Ext in place of ADJ (which adjusts daily prices)
  sessionShade.set(tf.src === '15a' && !tf.rth ? shadeRuns(bars) : []);
  $('#extBtn').hidden = !tf.intraday;
  $('#adjBtn').hidden = !!tf.intraday;
  if (!keepRange && bars.length) applyVisibleRange();
  state.cmpBase = null;
  if (state.cmpBars) updateCompareLegend();
  drawings.refresh();
  updateLegend(null);
  $('#volLegend').hidden = !hasVol;
  drawRS();
}
/** Rising candles hollow (a green outline) as on TradingView, falling ones solid red; or both solid. */
function candleColors() {
  return {
    upColor: settings.hollow || studio() ? 'rgba(0, 0, 0, 0)' : TH.up, downColor: TH.down,
    borderVisible: true, borderUpColor: TH.up, borderDownColor: TH.down,
    wickUpColor: TH.up, wickDownColor: TH.down,
  };
}
/** Back to the default view: the latest bars for this timeframe (or the chosen range) and both price scales fitted. */
function resetChart() {
  // a hidden chart (the phone's Watchlist tab is showing) has no width to fit to: reset once it's on screen
  if (!$('#chart').clientWidth || !chart.timeScale().width()) { state.resetPending = true; return; }
  state.resetPending = false;
  resetPriceScale();
  if (state.bars.length) applyVisibleRange();
}
function resetPriceScale() {
  chart.priceScale('right').applyOptions({ autoScale: true });
  try { vol.priceScale().applyOptions({ autoScale: true }); } catch { /* no volume pane */ }
  try { rsLine?.priceScale().applyOptions({ autoScale: true }); } catch { /* no RS pane */ }
}
function applyVisibleRange() {
  state.viewAuto = true;
  viewW = $('#chart').clientWidth;
  const bars = state.bars;
  const n = bars.length;
  const ts = chart.timeScale();
  if (state.range) {
    const from = RANGES.find((r) => r.id === state.range).from(bars);
    let i = bars.findIndex((b) => b.time >= from);
    if (i < 0) i = 0;
    ts.setVisibleLogicalRange({ from: i - 0.5, to: n - 1 + Math.max(2, Math.round((n - i) * 0.04)) });
  } else if (studio() && FRAME[state.tf]) {
    // Studio: the same span of time on every chart (at least 4 px a bar), the newest bar a set distance from the axis
    // On the phone: a shorter span (3 months, 1 year, 5 years) at least 5 px a bar, so the recent candles read
    const phone = isPhone();
    const tf = TIMEFRAMES[state.tf];
    // the 15-minute chart: one trading day, as on TradingView (64 bars from 4 am to 8 pm ET, or 26 for the regular
    // session alone), on the phone too
    const count = tf.src === '15a' ? (tf.rth ? 26 : 64)
      : Math.max(30, Math.min((phone ? FRAME_PHONE : FRAME)[state.tf], Math.round(ts.width() / (phone ? 5 : 4))));
    let gap = tf.src === '15a' ? Math.round(count * 0.12) : Math.max(3, Math.round(count * 0.05));
    // room on the right for the next earnings date when it's close (14 bars on the phone, 20 on the desktop)
    const e = !TIMEFRAMES[state.tf].intraday ? state.earnings.get(state.code) : null;
    const ahead = e && drawings ? drawings.timeToLogical(Date.parse(`${e.date}T00:00:00Z`) / 1000) - (n - 1) : NaN;
    if (ahead > 0 && ahead <= (phone ? 14 : 20)) gap = Math.max(gap, Math.ceil(ahead + 1.5));
    if (phone && tf.src === '15a' && n) {
      // the phone's 15-minute chart: the latest trading day alone, from its first bar (pre-market with EXT) to the
      // newest, so the price scale fits just today's candles and they fill the width (8 hours' room at least)
      const day = etDay(bars[n - 1].time);
      let i0 = n - 1;
      while (i0 > 0 && etDay(bars[i0 - 1].time) === day) i0--;
      ts.setVisibleLogicalRange({ from: i0 - 0.5, to: Math.max(n + 1.5, i0 + 31.5) });
      return;
    }
    ts.setVisibleLogicalRange({ from: n - count - 0.5, to: n - 1 + gap });
  } else {
    const count = Math.max(40, Math.min(220, Math.round(ts.width() / 7)));
    ts.setVisibleLogicalRange({ from: n - count, to: n + 6 });
  }
}
const FRAME = { D: 70, W: 70, M: 70, '15m': 64 }; // the same candle width: 3½ months, 16 months, 6 years; one day of 15 minutes
const FRAME_PHONE = { D: 34, W: 34, M: 34, '15m': 64 }; // the same candle width: 7 weeks, 8 months, 3 years; one day

// ---------------------------------------------------------------- legend
/** The price against a book's average cost, for the legend: +3.10% (green above the cost, red below). */
function costGap(cost) {
  const last = state.bars[state.bars.length - 1];
  if (!last || !(cost > 0)) return '';
  const g = (last.close / cost - 1) * 100;
  return `<span class="bk-g ${dirClass(g)}">${fmtPct(g)}</span>`;
}
/** Studio: the figures that lead the details and the phone's peek: your position, RS, the group. */
function studioFigures(code = state.code) {
  const last = state.bars.at(-1);
  const hs = holdingsOf(state.book, code);
  let gain = null;
  let usd = null;
  let sh = 0;
  if (hs.length && last && code === state.code) {
    let cost = 0;
    let costed = 0;
    for (const { lot } of hs) { sh += lot.shares; if (lot.avg) { cost += lot.avg * lot.shares; costed += lot.shares; } }
    if (costed > 0) { gain = (last.close / (cost / costed) - 1) * 100; usd = costed * last.close - cost; }
  }
  const r = code ? rsRating(code) : null;
  return { held: hs.length > 0, gain, usd, sh, r, fade: !!(r && rsFading(code, r) != null), g: code ? groupInfo(code) : null };
}
function dtHero(code) {
  const f = studioFigures(code);
  const n = groupRanks().length;
  const money = (v) => `${v >= 0 ? '+' : '−'}$${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  return `<div class="dt-hero">
    <div><small>Your position</small><b class="${f.gain == null ? 'mute' : dirClass(f.gain)}">${f.gain == null ? (f.held ? 'Held' : 'Not held') : fmtPct(f.gain)}</b><span>${f.usd != null ? `${money(f.usd)} · ${f.sh >= 10 ? Math.round(f.sh).toLocaleString('en-US') : +f.sh.toFixed(2)} shares` : '&nbsp;'}</span></div>
    <div><small>RS Rating</small><b class="${f.fade ? 'warn' : ''}">${f.r?.rating ?? '—'}${f.fade ? '↓' : ''}</b><span>${f.fade ? 'fading' : f.r ? 'of 99' : '&nbsp;'}</span></div>
    <div><small>Group</small><b>${f.g ? `#${f.g.rank}` : '—'}</b><span>${f.g ? `of ${n}` : '&nbsp;'}</span></div></div>`;
}
/** Studio on a phone: the peek under the chart (your position, RS, group); pull it up for the details as a sheet. */
function renderPeek() {
  const el = $('#mPeek');
  if (!el) return;
  const code = state.code;
  const last = state.barsCode && state.barsCode !== code ? null : state.bars.at(-1); // not the last stock's price
  const hs = holdingsOf(state.book, code);
  let gain = null;
  if (hs.length && last) {
    let cost = 0;
    let sh = 0;
    for (const { lot } of hs) if (lot.avg) { cost += lot.avg * lot.shares; sh += lot.shares; }
    if (sh > 0) gain = (last.close / (cost / sh) - 1) * 100;
  }
  const r = code ? rsRating(code) : null;
  const g = code ? groupInfo(code) : null;
  const e = code ? state.earnings.get(code) : null;
  const ed = e ? daysUntil(e.date) : -1;
  el.innerHTML = `<i class="m-peek-grab"></i><div class="m-peek-row">
    <div><small>Position</small><b class="${gain == null ? 'mute' : dirClass(gain)}">${gain == null ? (hs.length ? 'Held' : 'Not held') : fmtPct(gain)}</b></div>
    <div><small>RS</small><b>${r?.rating ?? '—'}${r && rsFading(code, r) != null ? ' <span class="warn">fading</span>' : ''}</b></div>
    <div><small>${ed >= 0 && ed <= 21 ? 'Earnings' : 'Group'}</small><b>${ed >= 0 && ed <= 21 ? (ed === 0 ? 'Today' : `${ed} days`) : g ? `#${g.rank}` : '—'}</b></div></div>`;
}
function setPhoneSheet(on) {
  $('#app').classList.toggle('m-dsheet', !!on);
  if (on) renderDetails();
}
function bindPhoneSheet() {
  const peek = $('#mPeek');
  const grab = $('#mDGrab');
  let y0 = null;
  const start = (e) => { y0 = e.touches[0].clientY; };
  peek.addEventListener('click', () => setPhoneSheet(true));
  peek.addEventListener('touchstart', start, { passive: true });
  peek.addEventListener('touchend', (e) => { if (y0 != null && e.changedTouches[0].clientY - y0 < -24) setPhoneSheet(true); y0 = null; });
  grab.addEventListener('touchstart', start, { passive: true });
  grab.addEventListener('touchend', (e) => { if (y0 != null && e.changedTouches[0].clientY - y0 > 30) setPhoneSheet(false); y0 = null; });
  grab.addEventListener('click', () => setPhoneSheet(false));
  $('#mDScrim').addEventListener('click', () => setPhoneSheet(false));
}
let heroLast = { code: null, price: null, timer: 0 };
/** Studio: the latest price, large, with the day's change. */
function renderHero() {
  // every timeframe: the price and its change from the previous day's close, as on the daily chart (a weekly or
  // monthly bar's own change runs from last week's or last month's close; a 15-minute bar's from 15 minutes ago)
  // One rule on every timeframe, the same as the list's: the latest price against the previous session's close.
  // The previous close: the quote's (checked against the history when it comes in), when the quote is for the latest
  // session; otherwise the daily history's close before that session
  const raw = state.curDaily;
  const own = state.bars[state.bars.length - 1];
  const last = raw?.[raw.length - 1];
  const intra = TIMEFRAMES[state.tf].intraday;
  const b = intra && last ? last : own; // the 15-minute bars run into after hours: the day's price is the session's
  let prevClose = NaN;
  if (raw?.length > 1) {
    let i = raw.length - 1;
    while (i >= 0 && raw[i].time >= last.time) i--;
    prevClose = raw[i]?.close;
  }
  const q = state.quotes.get(state.code);
  if (q?.prevClose > 0 && Number.isFinite(q.time) && last && (etKind(marketKind(metaOf(state.code))) ? etDay(q.time) : Math.floor(q.time / 86400) * 86400) === last.time) prevClose = q.prevClose;
  if (!(prevClose > 0)) prevClose = (state.bars[state.bars.length - 2] || own).close;
  const pv = { close: prevClose };
  const p = precisionOf(state.code, b.close);
  const chg = b.close - pv.close;
  const el = $('#lgHero');
  // the elements stay; only their text changes (rebuilding them restarted any effect and made the price jump)
  if (!el.querySelector('.h-price')) el.innerHTML = '<span class="h-price"></span><span class="h-chg"></span>';
  const [price, ch] = el.children;
  const txt = fmtNum(b.close, p);
  if (price.textContent !== txt) {
    if (heroLast.code === state.code && heroLast.price != null && b.close !== heroLast.price) {
      // a soft tint in the direction of the trade, fading back (no movement)
      price.classList.remove('tint-up', 'tint-down');
      price.classList.add(b.close > heroLast.price ? 'tint-up' : 'tint-down');
      clearTimeout(heroLast.timer);
      heroLast.timer = setTimeout(() => price.classList.remove('tint-up', 'tint-down'), 450);
    }
    price.textContent = txt;
    // keep the widest width this symbol has shown, so crossing 100.00 to 99.98 doesn't pull the change sideways
    if (heroLast.code !== state.code) { heroLast.w = 0; price.style.minWidth = ''; }
    const w = price.getBoundingClientRect().width;
    if (w > (heroLast.w || 0)) { heroLast.w = w; price.style.minWidth = `${Math.ceil(w)}px`; }
  }
  heroLast.code = state.code;
  heroLast.price = b.close;
  const chTxt = `${fmtSigned(chg, p)} ${fmtPct((chg / pv.close) * 100)}`;
  if (ch.textContent !== chTxt) ch.textContent = chTxt;
  ch.className = `h-chg ${dirClass(chg)}`;
}
let storyKey = '';
let baseMemo = { key: '', bases: [] };
/** Studio: the stock's story in one line: the base or breakout, RS, its group, earnings soon, and your position. */
function renderStory() {
  if (state.barsCode && state.barsCode !== state.code) { $('#lgStory').hidden = true; renderPeek(); return; } // still loading
  const el = $('#lgStory');
  const bars = state.bars;
  const code = state.code;
  if (!studio() || !bars.length) { el.hidden = true; return; }
  const last = bars[bars.length - 1];
  renderPeek();
  const key = [code, state.tf, bars.length, last.close, settings.bookLines, !!state.book, rsScores?.asOf, state.earnings.size, Object.keys(groupOf).length].join('|');
  if (key === storyKey) return;
  storyKey = key;
  const parts = [];
  const p = precisionOf(code, last.close);
  const n = bars.length - 1;
  if (state.tf === 'D' || state.tf === 'W') {
    const bk = `${code}|${state.tf}|${bars.length}|${bars[0].time}`;
    if (baseMemo.key !== bk) baseMemo = { key: bk, bases: findBases(bars, state.tf) };
    const b = baseMemo.bases[baseMemo.bases.length - 1];
    const unit = state.tf === 'W' ? 'week' : 'day';
    if (b?.broke && n - b.e <= (state.tf === 'W' ? 4 : 15)) {
      const ago = n - b.e;
      const vma = state.volMaVals?.[b.e];
      const rv = vma > 0 ? bars[b.e].volume / vma : null;
      const vs = (last.close / b.pivot - 1) * 100;
      parts.push(`Broke out <b>${ago === 0 ? (unit === 'day' ? 'today' : 'this week') : `${ago} ${unit}${ago > 1 ? 's' : ''} ago`}</b> from a ${b.type.toLowerCase()}${rv >= 1.2 ? ` on ${rv.toFixed(1)}× volume` : ''}`);
      parts.push(`${Math.abs(vs).toFixed(1)}% ${vs >= 0 ? 'above' : 'below'} the ${fmtNum(b.pivot, p)} pivot`);
    } else if (b && !b.broke) {
      const vs = (b.pivot / last.close - 1) * 100;
      parts.push(`In a ${b.weeks}-week ${b.type.toLowerCase()}, <b>${vs.toFixed(1)}% below</b> its ${fmtNum(b.pivot, p)} pivot`);
    }
  }
  if (!parts.length) {
    const s = scanStats(code);
    if (s.offHigh != null) parts.push(s.offHigh > -0.5 ? '<b>At its 52-week high</b>' : `${Math.abs(s.offHigh).toFixed(1)}% off its 52-week high`);
  }
  const r = rsRating(code);
  if (r?.rating != null) parts.push(`RS <b>${r.rating}</b>${rsFading(code, r) != null ? ', <span class="st-fade">fading</span>' : ''}`);
  const g = groupInfo(code);
  if (g) parts.push(`its group <b>#${g.rank}</b> of ${groupRanks().length}`);
  const e = state.earnings.get(code);
  if (e) {
    const d = daysUntil(e.date);
    if (d >= 0 && d <= 21) parts.push(`<span class="st-earn">earnings ${d === 0 ? 'today' : d === 1 ? 'tomorrow' : `in ${d} days`}</span>`);
  }
  const hs = holdingsOf(state.book, code);
  if (hs.length) {
    let sh = 0;
    let cost = 0;
    let costed = 0;
    for (const { lot } of hs) { sh += lot.shares; if (lot.avg) { cost += lot.avg * lot.shares; costed += lot.shares; } }
    const gain = costed > 0 ? (last.close / (cost / costed) - 1) * 100 : null;
    const shTxt = sh >= 10 ? Math.round(sh).toLocaleString('en-US') : +sh.toFixed(2);
    parts.push(`<span class="st-own">you hold ${shTxt} share${sh === 1 ? '' : 's'}${gain != null ? `, <span class="${dirClass(gain)}">${fmtPct(gain)}</span>` : ''}</span>`);
  }
  el.innerHTML = parts.join('<span class="st-sep"> · </span>');
  el.hidden = !parts.length;
  requestAnimationFrame(fitLegend);
}
function updateLegend(param) {
  const bars = state.bars;
  const code = state.code;
  const m = metaOf(code);
  $('#lgSym').textContent = ticker(code);
  $('#symBtnText').textContent = ticker(code);
  $('#lgName').textContent = m.name || '';
  $('#lgTf').textContent = { D: '1D', W: '1W', M: '1M' }[state.tf] || state.tf;
  const st = marketStatus(marketKind(m));
  const pill = $('#lgStatus');
  pill.textContent = st.open ? (marketKind(m) === 'crypto' ? '24/7' : 'Open') : 'Closed';
  pill.className = 'pill ' + (st.open ? 'pill-open' : 'pill-closed');
  renderExtLegend();
  renderSourcePill();

  if (state.barsCode && state.barsCode !== code) { // the bars on screen are the last stock's: no figures yet
    $('#lgHero').innerHTML = '<span class="sk sk-hero"></span>';
    $('#lgStory').hidden = true;
    $('#lgOhlc').innerHTML = ''; $('#lgMas').innerHTML = ''; $('#volLegend').innerHTML = ''; $('#rsLegend').innerHTML = '';
    if (studio()) renderStory();
    return;
  }
  if (!bars.length) { $('#lgOhlc').innerHTML = ''; $('#lgMas').innerHTML = ''; $('#volLegend').innerHTML = ''; return; }
  let i = bars.length - 1;
  if (param && param.logical != null && param.point) i = Math.max(0, Math.min(bars.length - 1, Math.round(param.logical)));
  const b = bars[i];
  const prev = bars[i - 1] || b;
  const p = precisionOf(code, b.close);
  const chg = b.close - prev.close;
  const cls = b.close >= b.open ? 'up' : 'down';
  // the hovered bar (the latest when not hovering), on one line as on TradingView
  $('#lgOhlc').innerHTML =
    ['O', 'H', 'L', 'C'].map((k, j) => `<span class="k">${k}</span><span class="v ${cls}">${fmtNum([b.open, b.high, b.low, b.close][j], p)}</span>`).join('') +
    `<span class="v ${dirClass(chg)}">${fmtSigned(chg, p)} (${fmtPct((chg / prev.close) * 100)})</span>`;
  $('#lgMas').innerHTML = (TIMEFRAMES[state.tf].intraday ? [] : [0, 1]).map((j) => ({ on: !state.maHidden[j], label: maLabel(j) })).map((cfg, j) =>
    `<button class="ma-chip${cfg.on ? '' : ' off'}" data-ma="${j}" title="${cfg.on ? 'Hide' : 'Show'} the ${settings.maWeeks[j]}-week average until the page reloads">` +
    `<i style="background:${j ? TH.ma2 : TH.ma1}"></i>${cfg.label}` +
    (cfg.on ? `<span class="v">${fmtNum(state.maVals?.[j]?.[i], p)}</span>` : '') + '</button>').join('') +
    patternChips() +
    (studio() ? '' : holdingsOf(state.book, code).length
      ? `<button class="ma-chip${settings.bookLines ? '' : ' off'}" data-booklines title="${settings.bookLines ? 'Hide' : 'Show'} your cost, stop and fills">` +
        `<i style="background:${TH.down}"></i>In your books</button>` +
        // the book lines' names live here, not on the lines (where they covered the candles)
        (settings.bookLines ? (state.bookLineInfo || []).map((l) =>
          `<span class="bk-item" title="${esc(l.title)}"><i class="bk-swatch ${l.style}" style="border-color:${l.color}"></i>${esc(l.label)}<span class="v">${fmtNum(l.price, p)}</span>${l.vsCost ? costGap(l.price) : ''}</span>`).join('') : '')
      : '');
  $('.legend').classList.toggle('hov', !!(param && param.point));
  $('.chart-wrap').classList.toggle('hov', !!(param && param.point));
  if (studio()) { renderHero(); if (!(param && param.point)) renderStory(); } else $('#lgStory').hidden = true;
  renderRsLegend(i);
  $('#volLegend').innerHTML = `<span class="k">Vol</span><span class="v ${cls}">${fmtVol(b.volume)}</span>` +
    `<span class="k">SMA ${settings.volMa}</span><span class="v vma">${fmtVol(state.volMaVals?.[i])}</span>`;
}
// ---------------------------------------------------------------- RS line and RS Rating (after Fred6724's "RS Rating")
/**
 * Below the volume: the RS line (the close over SPY's, x 100) with a blue dot where it makes a 52-week high, and the
 * RS Rating, 1 to 99: the stock's RS score (0.4 x 3-month + 0.2 x 6, 9 and 12-month performance, IBD's weighting)
 * ranked among every S&P 500 and S&P 400 member's, worked out by the relay once a trading day.
 */
let rsSeq = 0;
const rsBenchKey = () => `${state.tf}|${settings.adj}|${wantsFull(state.code) ? 'full' : '6y'}`;
let rsKind = null; // 'line' (IBD's RS line) or 'mansfield'
let rsBench = null; // { key, bars } SPY in the chart's timeframe
function ensureRsSeries(on, kind = 'line') {
  // switching styles: add the new series before removing the old, so the pane (and the volume pane's height) stays
  let old = null;
  if (on && rsLine && rsKind !== kind) {
    old = rsLine;
    rsLine = null;
    try { rsMarks?.detach?.(); } catch { /* already gone */ }
    rsMarks = null;
  }
  if (on && !rsLine && kind === 'mansfield') {
    // Mansfield RS: green above zero (beating its own 52-week trend against SPY), red below
    rsKind = kind;
    rsLine = chart.addSeries(LC.BaselineSeries, {
      baseValue: { type: 'price', price: 0 }, lineWidth: 1.5, priceLineVisible: false, lastValueVisible: true, crosshairMarkerVisible: false,
      topLineColor: TH.up, topFillColor1: withAlpha(TH.up, 0.28), topFillColor2: withAlpha(TH.up, 0.04),
      bottomLineColor: TH.down, bottomFillColor1: withAlpha(TH.down, 0.04), bottomFillColor2: withAlpha(TH.down, 0.28),
      priceFormat: { type: 'price', precision: 1, minMove: 0.1 },
    }, 2);
    rsLine.priceScale().applyOptions({ scaleMargins: { top: 0.3, bottom: 0.08 }, ticksVisible: true });
    rsLine.createPriceLine({ price: 0, color: TH.faint, lineWidth: 1, lineStyle: LC.LineStyle.Dashed, axisLabelVisible: false });
    rsMarks = null;
    if (!old) sizePanes();
  } else if (on && !rsLine) {
    rsKind = kind;
    rsLine = chart.addSeries(LC.LineSeries, {
      color: TH.accent, lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
      priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
    }, 2);
    // the line's level means nothing (a price over SPY's), only its shape: no numbers on its scale
    rsLine.priceScale().applyOptions({ scaleMargins: { top: 0.3, bottom: 0.08 }, ticksVisible: false });
    rsLine.applyOptions({ priceFormat: { type: 'custom', formatter: () => '', minMove: 0.0001 } });
    rsMarks = LC.createSeriesMarkers ? LC.createSeriesMarkers(rsLine, []) : null;
    if (!old) sizePanes();
  } else if (!on && rsLine) {
    old = null;
    try { rsMarks?.detach?.(); } catch { /* already gone */ }
    chart.removeSeries(rsLine);
    rsLine = null;
    rsMarks = null;
    rsKind = null;
    state.rsVals = null;
    state.mansVals = null;
    sizePanes();
  }
  if (old) chart.removeSeries(old);
  $('#rsLegend').hidden = !on;
}
async function drawRS({ live = false } = {}) {
  if (live && rsLiveUpdate()) return;
  const on = settings.rs !== false && !!state.provider && state.bars.length > 0 && state.code !== benchCode();
  // Mansfield needs a 52-week average: daily, weekly and monthly charts (intraday ones show the RS line)
  const kind = settings.rsMode === 'mansfield' && !TIMEFRAMES[state.tf].intraday ? 'mansfield' : 'line';
  ensureRsSeries(on, kind);
  if (!on || kind !== 'line') syncRsShade(null);
  if (!on) return;
  const seq = ++rsSeq;
  const tf = TIMEFRAMES[state.tf];
  const key = rsBenchKey();
  try {
    if (!live && (!rsBench || rsBench.key !== key || Date.now() - rsBench.at > 60e3)) {
      const rows = await state.provider.raw(benchCode(), tf.src, { full: wantsFull(state.code) });
      if (seq !== rsSeq) return;
      rsBench = { key, at: Date.now(), bars: buildBars(rows, tf, { kind: 'us', adjusted: settings.adj }) };
    }
  } catch { return; }
  if (!rsBench || rsBench.key !== key) return;
  const bars = state.bars;
  const sb = rsBench.bars;
  // SPY's close at or before each bar (coins and currencies trade when SPY doesn't)
  const vals = new Array(bars.length).fill(null);
  let j = 0;
  for (let i = 0; i < bars.length; i++) {
    while (j + 1 < sb.length && sb[j + 1].time <= bars[i].time) j++;
    if (sb[j] && sb[j].time <= bars[i].time && sb[j].close > 0) vals[i] = (bars[i].close / sb[j].close) * 100;
  }
  state.rsVals = vals;
  const tz = tzName();
  const shift = tf.intraday ? (t) => t + tzOffset(t, tz) : (t) => t;
  const span = state.tf === 'D' ? 252 : state.tf === 'W' ? 52 : state.tf === 'M' ? 12 : 0;
  // Mansfield RS: (RS line / its 52-week simple average - 1) x 100; 0 is the line's own year-long trend
  const m = new Array(bars.length).fill(null);
  if (span && settings.rsMode !== 'ibd') {
    let sum = 0;
    let n = 0;
    for (let i = 0; i < bars.length; i++) {
      if (vals[i] != null) { sum += vals[i]; n++; }
      if (i >= span && vals[i - span] != null) { sum -= vals[i - span]; n--; }
      if (i >= span - 1 && n === span && vals[i] != null) m[i] = (vals[i] / (sum / n) - 1) * 100;
    }
  }
  state.mansVals = settings.rsMode === 'ibd' || !span ? null : m;
  if (rsKind === 'mansfield') {
    rsLine.setData(bars.map((b, i) => (m[i] == null ? { time: shift(b.time) } : { time: shift(b.time), value: m[i] })));
    renderRsLegend(state.hovering ? null : bars.length - 1);
    return;
  }
  // both: the RS line drawn green while Mansfield is above 0 (leading), red below (lagging)
  const both = settings.rsMode === 'both';
  rsLine.setData(bars.map((b, i) => {
    if (vals[i] == null) return { time: shift(b.time) };
    const pt = { time: shift(b.time), value: vals[i] };
    if (both && m[i] != null && !studio()) pt.color = m[i] > 0 ? TH.up : TH.down;
    return pt;
  }));
  if (rsMarks) {
    const dots = [];
    if (span) {
      for (let i = span; i < bars.length; i++) {
        if (vals[i] == null) continue;
        let hi = true;
        for (let k = i - span; k < i; k++) if (vals[k] != null && vals[k] >= vals[i]) { hi = false; break; }
        if (hi) dots.push({ time: shift(bars[i].time), position: 'inBar', shape: 'circle', size: studio() ? 0.35 : 0.5, color: studio() ? TH.accent : '#2962ff' });
      }
    }
    setMarkersSafe(rsMarks, dots);
  }
  syncRsShade(studio() && both && span ? bars.map((b, i) => (m[i] == null ? { time: shift(b.time) } : { time: shift(b.time), value: m[i] })) : null);
  renderRsLegend(state.hovering ? null : bars.length - 1);
}
let rsShade = null;
/** Studio: Mansfield RS as a faint shading behind the RS line (green above its 52-week trend, coral below). */
function syncRsShade(data) {
  if (!data) {
    if (rsShade) { try { chart.removeSeries(rsShade); } catch { /* gone */ } rsShade = null; }
    return;
  }
  if (!rsShade) {
    rsShade = chart.addSeries(LC.BaselineSeries, {
      priceScaleId: 'mans', baseValue: { type: 'price', price: 0 }, lineWidth: 1,
      topLineColor: 'rgba(0, 0, 0, 0)', bottomLineColor: 'rgba(0, 0, 0, 0)',
      topFillColor1: withAlpha(TH.up, 0.16), topFillColor2: withAlpha(TH.up, 0.02),
      bottomFillColor1: withAlpha(TH.down, 0.02), bottomFillColor2: withAlpha(TH.down, 0.16),
      priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
    }, 2);
    rsShade.priceScale().applyOptions({ visible: false, scaleMargins: { top: 0.1, bottom: 0.05 } });
  }
  rsShade.setData(data);
}
/** A live trade: move only the RS line's newest point (and its colour). False when a full redraw is needed. */
function rsLiveUpdate() {
  const bars = state.bars;
  const n = bars.length;
  const vals = state.rsVals;
  const sb = rsBench?.bars;
  if (!rsLine || !vals || vals.length !== n || !sb?.length || rsBench.key !== rsBenchKey()) return false;
  const spy = sb[sb.length - 1];
  if (!(spy.time <= bars[n - 1].time) || !(spy.close > 0)) return false;
  vals[n - 1] = (bars[n - 1].close / spy.close) * 100;
  const tf = TIMEFRAMES[state.tf];
  const time = tf.intraday ? bars[n - 1].time + tzOffset(bars[n - 1].time, tzName()) : bars[n - 1].time;
  const span = state.tf === 'D' ? 252 : state.tf === 'W' ? 52 : state.tf === 'M' ? 12 : 0;
  let m = null;
  if (span && settings.rsMode !== 'ibd' && n >= span && state.mansVals) {
    let sum = 0;
    for (let i = n - span; i < n; i++) sum += vals[i] ?? NaN;
    m = Number.isFinite(sum) ? (vals[n - 1] / (sum / span) - 1) * 100 : null;
    state.mansVals[n - 1] = m;
  }
  if (rsKind === 'mansfield') { if (m != null) rsLine.update({ time, value: m }); }
  else {
    rsLine.update({ time, value: vals[n - 1], ...(settings.rsMode === 'both' && m != null && !studio() ? { color: m > 0 ? TH.up : TH.down } : {}) });
    if (rsShade && m != null) rsShade.update({ time, value: m });
  }
  renderRsLegend(state.hovering ? null : n - 1);
  return true;
}
let rsScores = null; // { asOf, dates, scores, sorted }
let rsScoresLoading = false;
async function loadRsScores() {
  const prov = state.provider;
  if (prov?.kind !== 'eodhd' || rsScoresLoading) return;
  const kept = store.get('rsScores', null);
  if (kept?.scores && kept.v === 5 && Date.now() - kept.at < 6 * 3600e3) {
    rsScores = { ...kept, sorted: Object.values(kept.scores).sort((a, b) => a - b) };
    renderRsLegend(null);
    return;
  }
  rsScoresLoading = true;
  const job = busyStart('list', 'rs', 'Loading RS ratings\u2026', { retry: loadRsScores });
  try {
    const r = await prov.get('/rs', { _why: 'rs' });
    store.set('rsScores', { v: 5, at: Date.now(), asOf: r.asOf, dates: r.dates, universe: r.universe, scores: r.scores, rel3: r.rel3, stats: r.stats, breadth: r.breadth });
    rsScores = { ...r, sorted: Object.values(r.scores).sort((a, b) => a - b) };
    rsOwn.clear();
  } catch (err) {
    rsScores = kept?.scores ? { ...kept, sorted: Object.values(kept.scores).sort((a, b) => a - b) } : { error: err.message };
  } finally {
    rsScoresLoading = false;
    job.end(rsScores?.error ? new Error(rsScores.error) : null);
  }
  renderRsLegend(null);
  if (state.pendingGroup) { const g = state.pendingGroup; state.pendingGroup = null; openGroup(g); }
  renderWatchlist();
  renderHealth();
  if (studio() && !state.hovering) renderStory();
  if (studio() && todayOpen()) renderToday();
}
/** The RS score from daily rows on the relay's five dates (for stocks outside the two indexes). */
function rsScoreFromRows(d) {
  if (!d?.length || rsScores?.dates?.length !== 5) return null;
  const byDate = new Map(d.map((r) => [new Date(r.time * 1000).toISOString().slice(0, 10), r]));
  const c = rsScores.dates.map((day) => { const r = byDate.get(day); return r ? (r.adj || r.close) : null; });
  if (c.some((v) => !(v > 0))) return null;
  return 0.4 * c[0] / c[1] + 0.2 * c[0] / c[2] + 0.2 * c[0] / c[3] + 0.2 * c[0] / c[4];
}
const rsOwn = new Map(); // code -> score worked out from its own daily rows
/** A stock's RS Rating: its score (a member's from the relay, otherwise from its own daily closes) ranked. */
function rsRating(code = state.code, rows = code === state.code ? state.curDaily : null) {
  if (!rsScores?.sorted?.length || rsScores.dates?.length !== 5) return null;
  const t = ticker(code);
  let score = code.endsWith('.US') ? rsScores.scores[t] : undefined;
  if (score == null) score = rsOwn.get(code);
  if (score == null && rows) { score = rsScoreFromRows(rows); if (score != null) rsOwn.set(code, score); }
  if (score == null) return null;
  const s = rsScores.sorted;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (s[m] < score) lo = m + 1; else hi = m; }
  return { rating: Math.max(1, Math.min(99, Math.round(1 + (98 * lo) / Math.max(1, s.length - 1)))), score, member: code.endsWith('.US') && rsScores.scores[t] != null };
}
/**
 * A high rating that is going stale: 80 or more, but 15% or more behind SPY over the last 3 months (the rating looks
 * back a year, so a leader that broke down keeps a high number for months).
 */
const FADE = -15;
function rsFading(code, r) {
  if (!r || r.rating < 80) return null;
  const rel = code.endsWith('.US') ? rsScores?.rel3?.[ticker(code)] : null;
  return rel != null && rel <= FADE ? rel : null;
}
/** The watchlist's RS column: the rating, green from 80, red under 40, amber with an arrow when fading. */
function rsCell(code) {
  const r = rsRating(code, null);
  const fade = rsFading(code, r);
  if (fade != null) {
    return `<span class="wl-rs fade" style="--rs:${r.rating}" title="RS Rating ${r.rating}, but fading: ${fade.toFixed(1)}% against SPY over the last 3 months. The rating looks back a year, so it stays high after a leader breaks down.">${r.rating}<i>↓</i></span>`;
  }
  if (!r) return `<span class="wl-rs" title="${rsScores?.sorted ? 'RS Rating needs a year of daily prices' : 'RS Rating loading'}">·</span>`;
  const cls = r.rating >= 80 ? ' up' : r.rating < 40 ? ' down' : '';
  return `<span class="wl-rs${cls}" style="--rs:${r.rating}" title="RS Rating ${r.rating} (score ${r.score.toFixed(3)}, ranked among the S&amp;P 500 and S&amp;P 400, ${esc(fmtDate(rsScores.asOf))})">${r.rating}</span>`;
}
function renderRsLegend(i) {
  const el = $('#rsLegend');
  try { // the top of the RS pane (panes can be dragged taller or shorter)
    const ps = chart.panes();
    if (ps[2]) el.style.top = `${ps[0].getHeight() + ps[1].getHeight() + 2 + 6}px`;
  } catch { /* not laid out yet */ }
  if (!rsLine || !state.rsVals || (state.barsCode && state.barsCode !== state.code)) { el.innerHTML = ''; return; }
  const k = i == null ? state.rsVals.length - 1 : i;
  const v = state.rsVals[k];
  const r = state.code === benchCode() ? null : rsRating();
  const cls = r ? (r.rating >= 80 ? 'up' : r.rating < 40 ? 'down' : '') : '';
  const title = r
    ? `RS Rating ${r.rating}: the RS score (${r.score.toFixed(3)}) ranked among ${rsScores.sorted.length} S&P 500 and S&P 400 stocks, as of ${fmtDate(rsScores.asOf)}. Score = 0.4 x 3-month + 0.2 x 6-month + 0.2 x 9-month + 0.2 x 12-month performance.${r.member ? '' : ' This stock is not a member; its score is ranked against theirs.'}`
    : rsScores?.error || 'RS Rating needs a year of daily prices.';
  // what the line says, in numbers that mean something: the gain or loss against SPY over 3 months (5 days on
  // intraday charts), and how far the line is from its 52-week high
  const bars = state.bars;
  const vals = state.rsVals;
  const intraday = !!TIMEFRAMES[state.tf].intraday;
  const back = (secs) => {
    const t = bars[k].time - secs;
    let lo = 0;
    let hi = k;
    while (lo < hi) { const m = (lo + hi) >> 1; if (bars[m].time < t) lo = m + 1; else hi = m; }
    return lo;
  };
  const bench = esc(ticker(benchCode()));
  let rel = '';
  const j = back(intraday ? 5 * 86400 : 91 * 86400);
  if (v != null && vals[j] != null && j < k && bars[k].time - bars[j].time > (intraday ? 3 : 80) * 86400) {
    const pct = (v / vals[j] - 1) * 100;
    rel = `<span class="k">${intraday ? '5D' : '3M'} vs ${bench}</span><span class="v ${dirClass(pct)}" title="How much ${esc(ticker(state.code))} beat (or lagged) ${bench} over the last ${intraday ? '5 days' : '3 months'}">${fmtPct(pct)}</span>`;
  }
  let high = '';
  if (!intraday && v != null) {
    const j1 = back(365 * 86400);
    let mx = -Infinity;
    for (let x = j1; x <= k; x++) if (vals[x] != null && vals[x] > mx) mx = vals[x];
    if (bars[k].time - bars[j1].time > 300 * 86400 && Number.isFinite(mx)) {
      const off = (v / mx - 1) * 100;
      high = off > -0.05
        ? `<span class="rs-hi" title="The RS line is at its highest in 52 weeks: the stock's best showing against the market in a year">● ${isPhone() ? '52w high' : 'RS at 52-wk high'}</span>`
        : `<span class="k" title="How far the RS line is below its 52-week high">${Math.abs(off).toFixed(1)}% below RS high</span>`;
    }
  }
  let head = `<span class="k rs-name">${isPhone() ? 'RS' : 'RS line'}</span>${rel}${high}`;
  const mv = state.mansVals;
  if (mv) {
    const unit = { D: 'day', W: 'week', M: 'month' }[state.tf] || 'bar';
    const m = mv?.[k];
    let since = '';
    if (m != null) {
      let x = k;
      while (x > 0 && mv[x - 1] != null && (mv[x - 1] > 0) === (m > 0)) x--;
      const nBars = k - x + 1;
      since = mv[x - 1] == null ? '' : `<span class="k" title="Since it crossed ${m > 0 ? 'above' : 'below'} zero on ${esc(fmtWhen(bars[x].time, { withTime: false, tz: 'UTC' }))}">${m > 0 ? 'above' : 'below'} 0 for ${nBars} ${unit}${nBars === 1 ? '' : 's'}</span>`;
    }
    const mans = `<span class="k rs-name${rsKind === 'mansfield' ? '' : ' rs-sub'}" title="Mansfield RS (Stan Weinstein): the RS line against its own 52-week average, in %. Above 0, the stock is beating its usual trend against ${bench}; below 0, lagging it. A cross above 0 is the classic sign of a new leader.${rsKind === 'mansfield' ? '' : ' It colors the RS line: green above 0, red below.'}">Mansfield</span>`
      + `<span class="v ${dirClass(m)}">${m == null ? '— (needs a year)' : (m > 0 ? '+' : '') + m.toFixed(1)}</span>${since}`;
    head = rsKind === 'mansfield' ? mans : `${head}<span class="rs-sep"></span>${mans}`;
  }
  if (studio()) {
    const full = el.innerHTML = head; // the long form, for the hover title
    const pct = v != null && vals[j] != null && j < k ? (v / vals[j] - 1) * 100 : null;
    let near = '';
    if (high.includes('rs-hi')) near = '<span class="rs-hi">at its high</span>';
    else { const mm = high.match(/([\d.]+)% below RS high/); if (mm && +mm[1] <= 5) near = '<span class="k">near its high</span>'; }
    const fade = r && rsFading(state.code, r) != null;
    el.innerHTML = `<span class="rs-name">RS</span>${r ? `<b class="${fade ? 'warn' : cls}">${r.rating}${fade ? '↓' : ''}</b>` : ''}`
      + (pct != null ? `<span class="v ${dirClass(pct)}">${fmtPct(pct)} ${intraday ? '5D' : '3M'}</span>` : '') + near;
    el.title = `${(full.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())}. ${title}`;
    return;
  }
  el.title = '';
  el.innerHTML = head
    + (r && rsFading(state.code, r) != null ? `<span class="rs-chip fade" title="${esc(`${title} Fading: ${rsFading(state.code, r).toFixed(1)}% against SPY over the last 3 months; the rating looks back a year, so it stays high after a leader breaks down.`)}>${isPhone() ? 'RS' : 'RS Rating'} <b>${r.rating}↓</b>${isPhone() ? '' : ' fading'}</span>`
      : r ? `<span class="rs-chip ${cls}" title="${esc(title)}">${isPhone() ? 'Rating' : 'RS Rating'} <b>${r.rating}</b></span>` : `<span class="k" title="${esc(title)}">RS Rating —</span>`);
}

// ---------------------------------------------------------------- enhanced volume (after TraderLion's Enhanced Volume)
const LIME = '#00E676';
/**
 * A bar's volume against its average: 'high' (at least volHigh x the average) with a close in the upper half of the
 * bar's range ('highUp', drawn lime), 'high' otherwise, 'low' (at most volLow x), or ''. `hv` marks the highest volume
 * in about a year (252 daily bars, 52 weekly).
 */
function volumeKind(bars, i, vma) {
  const b = bars[i];
  const avg = vma[i];
  if (!b || !(b.volume > 0) || !(avg > 0)) return { kind: '', rv: null, hv: false };
  const rv = b.volume / avg;
  const range = b.high - b.low;
  const upperClose = range > 0 ? (b.close - b.low) / range >= 0.5 : b.close >= b.open;
  const kind = rv >= settings.volHigh ? (upperClose ? 'highUp' : 'high') : rv <= settings.volLow ? 'low' : '';
  const span = state.tf === 'W' ? 52 : state.tf === 'D' ? 252 : 0;
  let hv = false;
  if (span && i >= span) {
    hv = true;
    for (let k = i - span; k < i; k++) if (bars[k].volume >= b.volume) { hv = false; break; }
  }
  return { kind, rv, hv };
}
function volumeColor(b, v) {
  if (studio()) return withAlpha(b.close >= b.open ? TH.up : TH.down, v.kind === 'highUp' || v.kind === 'high' ? 0.75 : v.kind === 'low' ? 0.14 : 0.32);
  if (v.kind === 'highUp') return LIME;
  if (v.kind === 'high') return b.close >= b.open ? TH.up : TH.down;
  return withAlpha(b.close >= b.open ? TH.up : TH.down, v.kind === 'low' ? 0.25 : 0.45);
}
/** Daily and weekly charts: high-volume bars labelled with the volume and % above average, HV, and an arrow on low-volume bars. */
let volSpacing = 0;
/** The daily or weekly bar is still trading: today's session (or this week's) hasn't closed yet. */
function barOpen(b) {
  const kind = marketKind(metaOf(state.code));
  const us = kind === 'us';
  let start = b.time;
  if (state.tf === 'W') { const day = Math.floor(b.time / 86400); start = (day - ((new Date(b.time * 1000).getUTCDay() + 6) % 7) + 4) * 86400; } // its Friday
  return Date.now() / 1000 < start + (us ? 21 * 3600 : kind === 'bond' ? 22 * 3600 : 86400); // 4 pm ET is 9 pm UTC at the latest (5 pm, 10 pm, for yields)
}
function drawVolumeMarks(times, vma) {
  if (!volMarks) return;
  const daily = state.tf === 'D' || state.tf === 'W';
  // no labels on a phone: the volume pane is too short for them (the lime and solid bars still show)
  if (!settings.volLabels || !daily || !state.hasVol || isPhone()) { volMarks.setMarkers([]); return; }
  state.volTimes = times;
  // labels need about 84 px: the biggest high-volume bars get theirs first, and a bar too close to a labelled one
  // keeps its color but no label (zoom in to see it)
  const spacing = chart.timeScale().options().barSpacing || 7;
  volSpacing = spacing;
  const gap = Math.max(3, Math.ceil((studio() ? 150 : 84) / spacing));
  const isHigh = (v) => v.kind === 'highUp' || v.kind === 'high' || v.hv;
  const order = state.bars.map((b, i) => i).filter((i) => isHigh(state.volKinds[i])).sort((a, b) => state.bars[b].volume - state.bars[a].volume);
  const labelled = [];
  const keep = new Set();
  for (const i of order) {
    if (labelled.some((k) => Math.abs(k - i) < gap)) continue;
    labelled.push(i);
    keep.add(i);
  }
  const list = [];
  state.bars.forEach((b, i) => {
    const v = state.volKinds[i];
    if (isHigh(v)) {
      if (!keep.has(i)) return;
      const pct = v.rv != null ? Math.round((v.rv - 1) * 100) : null;
      if (studio() && !v.hv) return; // Studio: only the year's biggest, as HV (the figures show while pointing)
      const text = studio() ? 'HV' : `${v.hv ? 'HV ' : ''}${fmtVol(b.volume)}${pct != null && pct > 0 ? ` +${pct}%` : ''}`;
      list.push({ time: times[i], position: 'aboveBar', shape: 'circle', size: 0, color: studio() ? TH.faint : v.kind === 'highUp' ? TH.up : TH.muted, text });
    } else if (v.kind === 'low' && !(i === state.bars.length - 1 && barOpen(b))) { // not while the bar is still filling
      list.push({ time: times[i], position: 'aboveBar', shape: 'arrowDown', size: 0.6, color: TH.faint });
    }
  });
  setMarkersSafe(volMarks, list);
}
/**
 * lightweight-charts can skip markers set in the same frame as a data swap (intraday to daily, say): set them, and
 * once more on the next frame unless newer ones came in.
 */
const markerTokens = new WeakMap();
function setMarkersSafe(plugin, list) {
  if (!plugin) return;
  plugin.setMarkers(list);
  const token = (markerTokens.get(plugin) || 0) + 1;
  markerTokens.set(plugin, token);
  requestAnimationFrame(() => {
    if (markerTokens.get(plugin) !== token) return;
    try { plugin.setMarkers([]); plugin.setMarkers(list); } catch { /* the series is gone */ }
  });
}

function renderSourcePill() {
  const el = $('#lgSrc');
  if (!state.provider) { el.hidden = true; return; }
  el.hidden = false;
  if (state.provider.kind === 'sample') {
    el.textContent = `Sample data to ${fmtWhen(Date.parse(state.provider.asOf + 'T12:00:00Z') / 1000, { withTime: false })}`;
    el.className = 'pill pill-src';
    el.title = 'Bundled sample prices. Connect EODHD in Settings for live data.';
  } else if (state.srcError) {
    el.textContent = 'EODHD offline';
    el.className = 'pill pill-err';
    el.title = state.srcError;
  } else if (state.live?.carries(state.code) && state.live.state.status === 'live'
    && (isLive(state.code) || marketStatus(marketKind(metaOf(state.code))).open)) {
    // "Live" only while the market is open or trades are arriving; a connected feed over a weekend isn't live
    el.textContent = 'Live';
    el.className = 'pill pill-live';
    el.title = isLive(state.code)
      ? 'Trades stream from Finnhub. Volume and history come from EODHD.'
      : 'Connected to Finnhub; no trades right now (the market may be closed).';
  } else {
    const q = state.quotes.get(state.code);
    const err = state.live?.carries(state.code) && state.live.state.status === 'error' ? state.live.state.message + ' ' : '';
    const open = marketStatus(marketKind(metaOf(state.code))).open;
    const when = q?.time ? fmtWhen(q.time) : '';
    el.textContent = open ? (when ? `Delayed, as of ${when.split(', ')[1]}` : 'Delayed') : (when ? `Last price ${when}` : 'Last price');
    el.className = 'pill pill-src';
    el.title = open ? `${err}EODHD quotes, refreshed every minute.` : `${err}The market is closed; this is the last price. Live trades resume at the open.`;
  }
}

// ---------------------------------------------------------------- loading
/** Older daily history (before the 6 years loaded by default) is fetched only when it's looked at. */
const fullCodes = new Set();
const wantsFull = (code) => state.tf === 'M' || fullCodes.has(code);
let fullLoading = null;
async function loadFullHistory() {
  const code = state.code;
  if (fullLoading === code || state.provider?.kind !== 'eodhd') return;
  fullLoading = code;
  try {
    const rows = await state.provider.raw(code, 'd', { full: true });
    fullCodes.add(code);
    if (code !== state.code || TIMEFRAMES[state.tf].src !== 'd') return;
    const tf = TIMEFRAMES[state.tf];
    const bars = buildBars(rows, tf, { kind: marketKind(metaOf(code)), adjusted: settings.adj });
    const added = bars.length - state.bars.length;
    state.curRows = rows;
    state.curDaily = rows;
    if (added <= 0) return; // a younger stock: nothing older
    const r = chart.timeScale().getVisibleLogicalRange();
    setBars(bars, { keepRange: true });
    if (r) chart.timeScale().setVisibleLogicalRange({ from: r.from + added, to: r.to + added }); // the same bars stay on screen
    applyCompare(); // SPY's older history for the compare line (the RS line refetches it with the bars)
  } catch { /* try again on the next scroll */ } finally {
    fullLoading = null;
  }
}
async function loadChart() {
  if (TIMEFRAMES[state.tf]?.src === '15a' && !studio()) { setTf('D'); return; } // the 15-minute chart is Studio's
  const seq = ++state.loadSeq;
  const code = state.code;
  const tf = TIMEFRAMES[state.tf];
  const fresh = state.barsCode !== code; // a new stock, not just another timeframe
  showMsg(`Loading ${ticker(code)}…`, 'loading');
  if (fresh) updateLegend(null); // its name at once, with no price until its bars come
  const job = busyStart('chart', 'chart', '', { now: fresh });
  try {
    const rows = await state.provider.raw(code, tf.src, { full: wantsFull(code) });
    if (seq !== state.loadSeq) return;
    foldLatest(code, rows, tf.src); // open on the price the list shows, not the one the history was fetched with
    state.curRows = rows;
    if (tf.src === 'd' && wantsFull(code)) state.curDaily = rows;
    state.barsCode = code;
    // the RS line still holds the last chart's dates until it's redrawn: on a switch between daily and 15-minute
    // bars they'd join the time axis and throw the opening view days back
    try { rsLine?.setData([]); rsShade?.setData([]); } catch { /* no RS pane */ }
    setBars(buildBars(rows, tf, { kind: marketKind(metaOf(code)), adjusted: settings.adj }));
    resetChart(); // every stock or timeframe opens on the reset view: the latest bars, both scales fitted
    renderExtLine();
    if (!extShown(code) && extSession() !== 'regular') loadExtOne(code);
    hideMsg();
    renderBookOverlay();
    applyCompare();
  } catch (err) {
    if (seq !== state.loadSeq) return;
    state.barsCode = code;
    setBars([]);
    showMsg(err.message || String(err), 'error');
  } finally {
    job.end(); // a failure shows in the chart's own message
  }
}
/** A stock found by search (in no list) has no price until the next poll, up to a minute away: fetch it now. */
async function quoteNow(code) {
  const prov = state.provider;
  if (!prov || state.quotes.has(code)) return;
  const job = busyStart('chart', 'quote', '');
  try {
    const [q] = await prov.quotes([code], 'opened');
    if (prov !== state.provider || !q || state.quotes.has(code)) return;
    state.quotes.set(code, q);
    if (code === state.code) { if (prov.live) await applyLive(q); else updateLegend(null); renderDetails(); }
  } catch { /* the minute's poll tries again */ } finally {
    job.end();
  }
}
async function loadDetails() {
  const seq = ++state.detailSeq;
  const code = state.code;
  state.daily = null;
  renderDetails();
  try {
    const [rows, bench] = await Promise.all([
      state.provider.raw(code, 'd', { full: wantsFull(code) }),
      state.provider.raw(benchCode(), 'd').catch(() => null),
    ]);
    if (seq !== state.detailSeq) return;
    foldLatest(code, rows, 'd');
    state.curDaily = rows;
    noteSplits(code, rows);
    state.benchDailyRaw = bench;
    state.benchDaily = bench ? buildBars(bench, TIMEFRAMES.D, { kind: 'us', adjusted: settings.adj }) : null;
    state.daily = buildBars(rows, TIMEFRAMES.D, { kind: marketKind(metaOf(code)), adjusted: settings.adj });
  } catch {
    state.daily = [];
  }
  renderDetails();
  if (studio() && state.bars.length && state.barsCode === code && !state.hovering) renderHero(); // the day's change, now it's known
  renderBookOverlay();
  if (maMode() === 'weekly-line' && state.bars.length) setBars(state.bars, { keepRange: true });
}
function showMsg(text, kind) {
  const el = $('#chartMsg');
  $('#chart').classList.toggle('swap', kind === 'loading'); // the old chart fades while the new one loads
  el.hidden = false;
  el.className = 'chart-msg ' + kind;
  el.textContent = text;
}
const hideMsg = () => { $('#chartMsg').hidden = true; $('#chart').classList.remove('swap'); };

let viewed = []; // the last stocks opened, newest first
async function selectSymbol(code, { fromList = false } = {}) {
  if (!code) return;
  state.code = code;
  store.set('code.' + state.provider.kind, code);
  store.set('recent.' + state.provider.kind, [code, ...store.get('recent.' + state.provider.kind, []).filter((c) => c !== code)].slice(0, 12));
  state.curRows = null;
  state.curDaily = null;
  drawings.setSymbol(code);
  updateLiveCodes();
  renderWatchlist();
  if (!fromList) scrollRowIntoView();
  loadResults(code);
  state.newsBar = -1;
  loadStockNews(code);
  ensureEarnings(code);
  // memory: full histories for this stock, the last ten viewed and the benchmark; the rest trimmed
  viewed = [code, ...viewed.filter((c) => c !== code)].slice(0, 10);
  state.provider?.trim?.(new Set([...viewed, benchCode()]));
  await Promise.all([loadChart(), loadDetails(), ensureMeta(code), quoteNow(code)]);
}
async function ensureMeta(code) {
  if (state.meta[code] || state.indexMeta[code] || state.providerMeta?.[code] || state.provider.kind !== 'eodhd') return;
  try {
    const hits = await state.provider.search(ticker(code));
    const m = hits.find((h) => h.code === code);
    if (m) {
      state.meta[code] = m;
      store.set('meta', state.meta);
      if (state.code === code) { updateLegend(null); renderDetails(); }
      renderWatchlist();
    }
  } catch { /* names are optional */ }
}

/** This copy's version, shown in Settings (keep in step with the cache name in sw.js). */
const APP_VERSION = 80;
{ const v = document.getElementById('appVersion'); if (v) v.textContent = `Version ${APP_VERSION}.`; }

// ---------------------------------------------------------------- fetching, shown on the phone
/** What each phone screen ('list' or 'today') is fetching now: a thin line over its rows, and a word at its foot. */
const busy = { list: new Map(), today: new Map(), chart: new Map() };
const busyErr = { list: new Map(), today: new Map(), chart: new Map() };
const busyUi = {};
let busySeq = 0;
/**
 * Mark a fetch for a screen. `label` is a string, or a function of { done, total } for one that counts;
 * `total` makes the line fill as it goes; `now` shows it at once; `retry` runs it again after a failure.
 * Returns { step(done), end(err) }.
 */
function busyStart(view, source, label, { total = 0, now = false, retry = null } = {}) {
  const id = ++busySeq;
  busy[view].set(id, { source, label, total, done: 0, now, at: Date.now() });
  busyErr[view].delete(source);
  renderBusy(view);
  return {
    step(done) { const x = busy[view].get(id); if (x) { x.done = done; renderBusy(view); } },
    end(err) {
      if (!busy[view].delete(id)) return;
      if (err) busyErr[view].set(source, { msg: String(err.message || err), retry });
      renderBusy(view);
    },
  };
}
function busyBar(view) {
  if (busyUi[view]) return busyUi[view];
  const host = { list: $('#wlRows'), today: $('#todayScreenBody'), chart: $('#chart') }[view];
  if (!host) return null;
  const el = document.createElement('div');
  el.className = 'm-load';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = '<i></i>';
  host.before(el);
  return (busyUi[view] = { el, shownAt: 0, t: 0 });
}
/** The line: hidden for a fetch done within 300 ms; once up, it stays 0.7 s (1.2 s after a pull or a list picked), then fades. */
function renderBusy(view) {
  const b = busyBar(view);
  if (!b) return;
  const items = [...busy[view].values()];
  const on = b.el.classList.contains('on');
  clearTimeout(b.t);
  const det = items.find((x) => x.total > 0);
  if (items.length) b.el.classList.toggle('det', !!det);
  if (det) b.el.style.setProperty('--p', String(Math.min(1, Math.max(0.04, det.done / det.total))));
  else if (!items.length && b.el.classList.contains('det')) b.el.style.setProperty('--p', '1');
  b.el.classList.toggle('err', !items.length && busyErr[view].size > 0);
  // one you asked for (a pull, a list picked) shows at once and stays long enough to be seen
  if (items.some((x) => x.now)) b.hold = 1200;
  if (items.length && !on) {
    const wait = b.hold ? 0 : Math.max(0, 300 - (Date.now() - Math.min(...items.map((x) => x.at))));
    b.t = setTimeout(() => { if (busy[view].size) { b.el.classList.add('on'); b.shownAt = Date.now(); } renderFreshness(); }, wait);
  } else if (!items.length && on) {
    b.t = setTimeout(() => { b.el.classList.remove('on'); b.hold = 0; renderFreshness(); }, Math.max(0, (b.hold || 700) - (Date.now() - b.shownAt)));
  } else if (!items.length) b.hold = 0;
  renderFreshness();
}
/** The foot of a phone screen while it fetches (or after it failed), or null for the usual "updated" line. */
function busyFoot(view) {
  if (!isPhone()) return null;
  const items = [...busy[view].values()];
  if (items.length && busyUi[view]?.el.classList.contains('on')) {
    const x = items.find((i) => i.total > 0) || items[items.length - 1];
    const label = typeof x.label === 'function' ? x.label(x) : x.label;
    return `<span class="m-spin"></span>${esc(label)}`;
  }
  if (!items.length && busyErr[view].size) {
    const msg = [...busyErr[view].values()][0].msg;
    return `<button type="button" class="m-retry" data-retry="${view}" title="${esc(msg)}">Couldn’t update · <b>Tap to retry</b></button>`;
  }
  return null;
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-retry]');
  if (!b) return;
  const view = b.dataset.retry;
  const runs = new Set([...busyErr[view].values()].map((x) => x.retry).filter(Boolean));
  busyErr[view].clear();
  renderBusy(view);
  for (const run of runs) run();
});

// ---------------------------------------------------------------- live quotes
let pollTimer = null;
// ---- what's fetched, and when: each delayed quote is an EODHD call, so only the ones that can have changed
/** Work skipped while the page was hidden, done when it's back on screen. */
const missed = new Set();
const away = () => document.visibilityState === 'hidden';
document.addEventListener('visibilitychange', () => {
  if (away()) return;
  const run = [...missed];
  missed.clear();
  for (const fn of run) fn();
  if (!run.includes(pollQuotes) && state.provider?.live && Date.now() - lastPoll > 20e3) pollQuotes();
});
/** The date (ET) of the last US session that has closed. */
function lastUsClose() {
  let t = Date.now();
  let e = etParts(t);
  if (isUsTradingDay(e.date) && e.mins >= (isEarlyClose(e.date) ? 780 : 960)) return e.date;
  do { t -= 86400e3; e = etParts(t); } while (!isUsTradingDay(e.date));
  return e.date;
}
/**
 * Whether a symbol's delayed quote is worth fetching now. Market open: yes, unless live trades are moving its price
 * (then its day's open and volume every 5 minutes). Market closed: only until its closing price is in (US: a quote
 * fetched 30 minutes after the last close, or a last trade at the close); other markets every 30 minutes.
 */
function needsQuote(code, q = state.quotes.get(code)) {
  const kind = marketKind(metaOf(code));
  // in the US session the price comes from live trades or the real-time IEX feed each minute: EODHD's delayed quote
  // (the day's volume, the official figures) every 5 minutes is enough
  if (marketStatus(kind).open) return !((isLive(code) || (kind === 'us' && !state.provider?.noSnap && extSession() === 'regular')) && q?.at && Date.now() - q.at < 5 * 60e3);
  if (!q?.at) return true;
  if (kind !== 'us') return Date.now() - q.at > 30 * 60e3;
  const day = lastUsClose();
  const close = isEarlyClose(day) ? 780 : 960;
  const f = etParts(q.at);
  if (f.date > day || (f.date === day && f.mins >= close + 30)) return false; // fetched well after the close
  const t = q.time ? etParts(q.time * 1000) : null;
  if (t && t.date === day && t.mins >= close - 1) return false; // its last trade is the close
  return Date.now() - q.at > 5 * 60e3; // still settling
}

async function pollQuotes({ now = false } = {}) {
  clearTimeout(pollTimer);
  const prov = state.provider;
  if (!prov) return;
  if (away()) { missed.add(pollQuotes); return; } // nothing while hidden: at once when it's back
  const list = activeList();
  const big = isBig();
  // a big list: the chart and the rows on screen every minute; every stock in it on a slow sweep
  const codes = [...new Set([...(big ? state.visibleCodes : list.codes), state.code].filter(Boolean))];
  // a pull or a list picked: all of them; otherwise only those that can have changed
  const due = now === true ? codes : codes.filter((c) => needsQuote(c));
  lastPoll = Date.now();
  updateLiveCodes();
  if (big) sweepQuotes(list);
  const job = due.length ? busyStart('list', 'quotes', 'Updating prices…', { now: now === true, retry: () => pollQuotes({ now: true }) }) : null;
  let jobErr = null;
  try {
    const qs = due.length ? await prov.quotes(due, now === true ? 'refresh' : 'poll') : [];
    if (prov !== state.provider) return;
    state.srcError = null;
    state.quoteAt = Date.now();
    for (const q of qs) {
      const cur = state.quotes.get(q.code);
      if (cur && (isLive(q.code) || (cur.src === 'iex' && cur.time > q.time && extSession() === 'regular'))) {
        // A live or real-time trade is newer than EODHD's delayed quote: keep its price, take the day's figures.
        Object.assign(cur, { prevClose: q.prevClose, open: q.open, volume: q.volume, at: q.at });
        if (Number.isFinite(q.high)) cur.high = Math.max(cur.high, q.high);
        if (Number.isFinite(q.low)) cur.low = Math.min(cur.low, q.low);
        cur.change = cur.price - cur.prevClose;
        cur.changeP = (cur.change / cur.prevClose) * 100;
        continue;
      }
      state.quotes.set(q.code, q);
      if (q.code === state.code && prov.live) await applyLive(q);
    }
    // the US session: every stock's latest real-time trade (IEX, one call for all), between EODHD's delayed quotes
    if (await applySnap(codes) === false) return;
    if (isLive(state.code) || (TIMEFRAMES[state.tf].src === '15a' && extSession() !== 'closed')) await refreshHistory();
  } catch (err) {
    jobErr = err;
    if (prov !== state.provider) return;
    if (!state.srcError) toast(err.message || String(err));
    state.srcError = err.message || String(err);
  } finally {
    job?.end(prov === state.provider ? jobErr : null);
  }
  renderWatchlist();
  renderDetails();
  renderSourcePill();
  renderFreshness();
  if (prov.live) {
    const anyOpen = codes.some((c) => marketStatus(marketKind(metaOf(c))).open);
    pollTimer = setTimeout(pollQuotes, anyOpen ? 60e3 : 5 * 60e3);
  }
}

/** The codes the price polls cover: the list's (a big list: the rows on screen) and the open stock. */
const pollCodes = () => [...new Set([...(isBig() ? state.visibleCodes : activeList().codes), state.code].filter(Boolean))];
/**
 * The US session: the latest real-time trade of each stock not streaming live (Alpaca's free IEX feed, one call for
 * all, no EODHD calls) onto the quotes held. False when the provider changed meanwhile.
 */
async function applySnap(codes) {
  const prov = state.provider;
  if (extSession() !== 'regular' || !prov?.snap || prov.noSnap) return true;
  const snap = await prov.snap(codes.filter((c) => !isLive(c) && state.quotes.get(c)));
  if (prov !== state.provider) return false;
  let moved = false;
  const byTicker = new Map(codes.map((c) => [ticker(c), c]));
  for (const [t, x] of Object.entries(snap || {})) {
    const code = byTicker.get(t);
    const cur = code && state.quotes.get(code);
    if (!cur || !(x.p > 0) || !(x.t > (cur.time || 0))) continue; // not newer than what's held
    cur.price = x.p;
    cur.time = x.t;
    if (!(cur.prevClose > 0) && x.pc > 0) cur.prevClose = x.pc;
    if (Number.isFinite(cur.high)) cur.high = Math.max(cur.high, x.p);
    if (Number.isFinite(cur.low)) cur.low = Math.min(cur.low, x.p);
    if (cur.prevClose > 0) { cur.change = x.p - cur.prevClose; cur.changeP = (cur.change / cur.prevClose) * 100; }
    cur.src = 'iex';
    moved = true;
    if (code === state.code && prov.live) await applyLive(cur);
  }
  return moved ? 'moved' : true;
}
/** Every 15 seconds in the US session while the page is on screen: the real-time prices (free; the relay shares them). */
let snapTimer = null;
async function snapTick() {
  clearTimeout(snapTimer);
  snapTimer = setTimeout(snapTick, 15e3);
  const prov = state.provider;
  if (away() || !prov?.snap || prov.noSnap || !state.quotes.size) return;
  const s = extSession();
  // what's covered: the open list (all of a big one, not just the rows on screen) and your holdings, wherever they are
  const codes = [...new Set([...activeList().codes.slice(0, 1000), state.code, ...holdingCodes()].filter(Boolean))];
  try {
    if (EXT_SESSIONS.includes(s)) { await snapExt(codes, s); return; }
    if (s !== 'regular') return;
    if (await applySnap(codes) === 'moved') {
      renderWatchlist();
      if (studio() && !state.hovering) updateLegend(null);
      if ($('#app').classList.contains('dt-open') || document.querySelector('.app.m-details')) renderDetails();
    }
  } catch { /* the next tick */ }
}

/**
 * Pre-market from 8:00 and after hours until 5:00 pm ET, when IEX trades, and the overnight session (8 pm to 4 am ET,
 * Alpaca's overnight feed): each US stock's latest real-time trade as its extended-hours price (outside those hours,
 * EODHD's delayed quote and the live trades of streamed stocks).
 */
async function snapExt(codes, s) {
  const mins = etParts(Date.now()).mins;
  const prov = state.provider;
  // before 8 am, when IEX hasn't opened: the night's last trade (8 pm to 4 am), with its time. After hours past 5 pm,
  // when IEX has closed, its last after-hours trade stays, with its time.
  const kind = s === 'pre' && mins < 480 ? 'night' : s;
  const night = kind === 'night' ? nightOf(s === 'night' ? Date.now() : Date.now() - (mins - 230) * 60e3) : null;
  const today = night || etParts(Date.now()).date;
  const us = codes.filter((c) => c.endsWith('.US') && !isLive(c));
  if (kind === 'night' && !night) return;
  const snap = await prov.snap(us, night ? 'overnight' : null);
  if (prov !== state.provider || !snap) return;
  for (const code of us) {
    const x = snap[ticker(code)];
    if (!(x?.p > 0) || !x.t) continue;
    const e = etParts(x.t * 1000);
    if (night ? nightOf(x.t * 1000) !== night : e.date !== today || (s === 'pre' ? e.mins < 240 || e.mins >= 570 : e.mins < 960)) continue; // a trade in this window
    const held = ext.get(tickerOf(code));
    if (held && held.kind === kind && held.date === today && held.time >= x.t * 1000) continue; // not newer
    if (held && held.time > x.t * 1000) continue; // a newer price from elsewhere (pre-market's first trades)
    extTrade(code, x.p, x.t, kind);
  }
  if (s === 'pre' || s === 'post') await lateExt(us, prov);
}
/**
 * Pre-market and after hours: IEX barely trades after 5 pm and not before 8 am (and EODHD's extended quote has gone
 * stale), so the whole market's last minute, 15 minutes late, stands in wherever it's newer. Once a minute a stock.
 */
const lateAsked = new Map(); // code -> when it was last asked
async function lateExt(us, prov) {
  const now = Date.now();
  const want = us.filter((c) => now - (lateAsked.get(c) || 0) > 60e3);
  if (!want.length || !prov.late) return;
  for (const c of want) lateAsked.set(c, now);
  const r = await prov.late(want);
  if (prov !== state.provider || !r) return;
  const today = etParts(now).date;
  let moved = false;
  for (const code of want) {
    const x = r[ticker(code)];
    if (!(x?.p > 0) || !x.t) continue;
    const kind = extSession(x.t * 1000);
    if ((kind !== 'pre' && kind !== 'post') || etParts(x.t * 1000).date !== today) continue; // this morning's or this evening's
    const held = ext.get(tickerOf(code));
    if (held && held.time >= x.t * 1000) continue; // a newer trade (IEX, live) stays
    extTrade(code, x.p, x.t, kind);
    moved = true;
  }
  if (moved && qsOpen()) qsRender();
}

/** Fold a quote into the cached rows, then into the chart's last bar. */
async function applyLive(q) {
  const prov = state.provider;
  const code = q.code;
  const kind = marketKind(metaOf(code));
  if (!Number.isFinite(q.time)) return;
  const dayT = etKind(kind)
    ? (() => { const w = q.time + tzOffset(q.time, 'America/New_York'); return Math.floor(w / 86400) * 86400; })()
    : Math.floor(q.time / 86400) * 86400;
  try {
    const d = await prov.raw(code, 'd', { full: wantsFull(code) });
    const last = d[d.length - 1];
    if (last && last.time === dayT) {
      last.high = Math.max(last.high, q.high || q.price);
      last.low = Math.min(last.low, q.low || q.price);
      last.close = q.price;
      last.adj = q.price;
      last.volume = Math.max(last.volume, q.volume || 0);
    } else if (last && dayT > last.time && Number.isFinite(q.open)) {
      d.push({ time: dayT, open: q.open, high: q.high, low: q.low, close: q.price, volume: q.volume || 0, adj: q.price });
    }
    const tf = TIMEFRAMES[state.tf];
    if (tf.intraday && marketStatus(kind).open) {
      const rows = await prov.raw(code, tf.src);
      const lastR = rows[rows.length - 1];
      const sec = tf.src === '5m' ? 300 : 3600;
      const off = lastR.time % sec;
      const bucket = Math.floor((q.time - off) / sec) * sec + off;
      const prevVol = state.lastVol.get(code);
      const dv = prevVol != null && q.volume >= prevVol ? q.volume - prevVol : 0;
      if (bucket === lastR.time) {
        lastR.high = Math.max(lastR.high, q.price);
        lastR.low = Math.min(lastR.low, q.price);
        lastR.close = q.price;
        lastR.volume += dv;
      } else if (bucket > lastR.time) {
        rows.push({ time: bucket, open: q.price, high: q.price, low: q.price, close: q.price, volume: dv });
      }
    }
    state.lastVol.set(code, q.volume);
    if (code !== state.code) return;
    const rows = await prov.raw(code, tf.src);
    const bars = buildBars(rows, tf, { kind, adjusted: settings.adj });
    const range = chart.timeScale().getVisibleLogicalRange();
    setBars(bars, { keepRange: true });
    if (range) chart.timeScale().setVisibleLogicalRange(range);
    state.daily = buildBars(d, TIMEFRAMES.D, { kind, adjusted: settings.adj });
  } catch { /* the next poll tries again */ }
}

// ---------------------------------------------------------------- live trades (Finnhub)
const isLive = (code) => Date.now() - (state.liveAt.get(code) || 0) < 120e3;
/**
 * What streams (Finnhub, 50 at most): the open chart, SPY when compared, then the list; for a big list only the rows
 * on screen, which change as you scroll. The rest of a big list has delayed quotes.
 */
function updateLiveCodes() {
  if (!state.live || !state.lists) return;
  const rows = isBig() ? state.visibleCodes : activeList().codes;
  state.live.setCodes([state.code, settings.compare ? benchCode() : null, ...rows].filter(Boolean));
}
const liveDirty = new Set();
let flushTimer = null;
let lastListDraw = 0;
let listDrawTimer = null;
let lastPanels = 0;
const shownLiveErrors = new Set();
function onLiveStatus(st) {
  renderSourcePill();
  if (st.status === 'error' && !shownLiveErrors.has(st.message)) {
    shownLiveErrors.add(st.message);
    toast(st.message);
  }
}
function onTrade(code, price, volume, t) {
  const kind = marketKind(metaOf(code));
  if (kind === 'us' && !marketStatus('us').open) {
    extTrade(code, price, t); // bars cover the regular session
    // ... except the 15-minute chart's, which has pre-market and after-hours candles too
    if (code === state.code && TIMEFRAMES[state.tf].src === '15a' && !TIMEFRAMES[state.tf].rth && extSession(t * 1000) !== 'closed') {
      foldIntraday(price, t);
      liveDirty.add(code);
      if (!flushTimer) flushTimer = setTimeout(flushLive, 250);
    }
    return;
  }
  state.liveAt.set(code, Date.now());
  state.tradeAt = Date.now();
  let q = state.quotes.get(code);
  if (!q) {
    q = { code, price, prevClose: NaN, change: NaN, changeP: NaN, open: price, high: price, low: price, volume: 0, time: t };
    state.quotes.set(code, q);
  }
  q.price = price;
  q.time = t;
  q.high = Number.isFinite(q.high) ? Math.max(q.high, price) : price;
  q.low = Number.isFinite(q.low) ? Math.min(q.low, price) : price;
  if (Number.isFinite(q.prevClose)) {
    q.change = price - q.prevClose;
    q.changeP = (q.change / q.prevClose) * 100;
  }
  if (code === state.code) foldTrade(code, price, t);
  if (code === benchCode() && state.cmpBars) {
    foldRows(state.benchRows, TIMEFRAMES[state.tf].src === 'd', 'us', price, t);
  }
  liveDirty.add(code);
  if (!flushTimer) flushTimer = setTimeout(flushLive, 250);
}
/** Put a trade into cached rows: a daily row (by market day) or an intraday one (by bar). */
function foldRows(rows, daily, kind, price, t) {
  if (!rows?.length) return;
  const last = rows[rows.length - 1];
  if (daily) {
    const dayT = etKind(kind) ? etDay(t) : Math.floor(t / 86400) * 86400;
    if (last.time === dayT) {
      last.high = Math.max(last.high, price); last.low = Math.min(last.low, price); last.close = price; last.adj = price;
    } else if (dayT > last.time) {
      rows.push({ time: dayT, open: price, high: price, low: price, close: price, volume: 0, adj: price });
    }
    return;
  }
  const gap = rows.length > 1 ? rows[rows.length - 1].time - rows[rows.length - 2].time : 3600;
  const sec = gap <= 300 ? 300 : gap <= 900 ? 900 : 3600;
  const off = last.time % sec;
  const bucket = Math.floor((t - off) / sec) * sec + off;
  if (bucket === last.time) {
    last.high = Math.max(last.high, price); last.low = Math.min(last.low, price); last.close = price;
  } else if (bucket > last.time) {
    rows.push({ time: bucket, open: price, high: price, low: price, close: price, volume: 0 });
  }
}
const etDay = (t) => Math.floor((t + tzOffset(t, 'America/New_York')) / 86400) * 86400;

/**
 * Bring a symbol's kept history up to the newest price held for it (the last live trade, or the last quote). Trades
 * for a symbol that isn't on the chart move only its quote, and a history is kept up to 15 minutes, so without this
 * a chart opened from the list showed an older price than the row until its next trade.
 */
function foldLatest(code, rows, src) {
  const q = state.quotes.get(code);
  if (!q || !rows?.length || !Number.isFinite(q.price) || !Number.isFinite(q.time) || q.sessionClose) return;
  const kind = marketKind(metaOf(code));
  const last = rows[rows.length - 1];
  if (src !== 'd') {
    if (marketStatus(kind).open) foldRows(rows, false, kind, q.price, q.time);
    return;
  }
  const dayT = etKind(kind) ? etDay(q.time) : Math.floor(q.time / 86400) * 86400;
  const hi = Math.max(q.price, Number.isFinite(q.high) ? q.high : q.price);
  const lo = Math.min(q.price, Number.isFinite(q.low) ? q.low : q.price);
  if (last.time === dayT) {
    last.high = Math.max(last.high, hi);
    last.low = Math.min(last.low, lo);
    last.close = q.price;
    last.adj = q.price;
    if (Number.isFinite(q.volume)) last.volume = Math.max(last.volume, q.volume);
  } else if (dayT > last.time && (marketStatus(kind).open || sessionQuote(kind, q.time))) {
    // a session the history hasn't added yet: while it trades, and after its close until EODHD's evening update
    rows.push({ time: dayT, open: Number.isFinite(q.open) ? q.open : q.price, high: hi, low: lo, close: q.price, volume: Number.isFinite(q.volume) ? q.volume : 0, adj: q.price });
  }
}
/** A US quote from a session (a trading day, at or after its 9:30 ET open), not from the pre-market before it. */
function sessionQuote(kind, t) {
  if (kind !== 'us' || !Number.isFinite(t)) return false;
  const e = etParts(t * 1000);
  return isUsTradingDay(e.date) && e.mins >= 570;
}
/** Put a trade into the open chart's cached rows: today's daily bar and the current intraday bar. */
/** Put a trade into the open intraday chart's cached rows: the current bar, or a new one. */
function foldIntraday(price, t) {
  const tf = TIMEFRAMES[state.tf];
  const rows = state.curRows;
  if (tf.intraday && rows?.length) {
    const sec = tf.src === '5m' ? 300 : tf.src === '15a' ? 900 : 3600;
    const lastR = rows[rows.length - 1];
    const off = lastR.time % sec;
    const bucket = Math.floor((t - off) / sec) * sec + off;
    if (bucket === lastR.time) {
      lastR.high = Math.max(lastR.high, price);
      lastR.low = Math.min(lastR.low, price);
      lastR.close = price;
    } else if (bucket > lastR.time) {
      rows.push({ time: bucket, open: price, high: price, low: price, close: price, volume: 0 });
    }
  }
}
function foldTrade(code, price, t) {
  const kind = marketKind(metaOf(code));
  const d = state.curDaily;
  if (d?.length) {
    const dayT = etKind(kind)
      ? Math.floor((t + tzOffset(t, 'America/New_York')) / 86400) * 86400
      : Math.floor(t / 86400) * 86400;
    const last = d[d.length - 1];
    if (last.time === dayT) {
      last.high = Math.max(last.high, price);
      last.low = Math.min(last.low, price);
      last.close = price;
      last.adj = price;
    } else if (dayT > last.time) {
      d.push({ time: dayT, open: price, high: price, low: price, close: price, volume: 0, adj: price });
    }
  }
  foldIntraday(price, t);
}
function flushLive() {
  flushTimer = null;
  if (liveDirty.has(state.code)) redrawLastBar();
  if (liveDirty.has(benchCode()) && state.cmpBars) drawCompare();
  const onScreen = isBig() ? state.visibleCodes : activeList().codes;
  if (onScreen.some((c) => liveDirty.has(c))) {
    const wait = 1000 - (Date.now() - lastListDraw);
    if (wait <= 0) renderWatchlist();
    else if (!listDrawTimer) listDrawTimer = setTimeout(() => { listDrawTimer = null; renderWatchlist(); }, wait);
  }
  liveDirty.clear();
  if (Date.now() - lastPanels > 1000) {
    lastPanels = Date.now();
    drawRS({ live: true });
    if (state.curDaily) {
      const d = state.daily;
      const t = tailBars(state.curDaily, TIMEFRAMES.D);
      const last = t[t.length - 1];
      if (d?.length && last && d[d.length - 1].time === last.time) d[d.length - 1] = last;
      else state.daily = buildBars(state.curDaily, TIMEFRAMES.D, { kind: marketKind(metaOf(state.code)), adjusted: settings.adj });
    }
    renderDetails();
    renderSourcePill();
  }
}
/** Redraw only the newest bar (and its averages) when that's all a trade changed. */
/**
 * A trade moved the newest bar: rebuild just that bar from the last rows of the history (the same result as
 * rebuilding everything: split and dividend factors are 1 for the newest rows, and a month is about 23 rows), and
 * only the newest value of the averages and the volume colouring. A new bar, or anything unexpected, redraws all.
 */
const TAIL_ROWS = 80;
const tailBars = (rows, tf) => buildBars(rows.slice(-TAIL_ROWS), tf, { kind: marketKind(metaOf(state.code)), adjusted: settings.adj });
function redrawLastBar() {
  const tf = TIMEFRAMES[state.tf];
  const rows = tf.src === 'd' ? state.curDaily || state.curRows : state.curRows;
  if (!rows?.length) return;
  const tail = tailBars(rows, tf);
  const b = tail[tail.length - 1];
  const n = state.bars.length;
  if (!n || !b || b.time !== state.bars[n - 1].time) {
    const range = chart.timeScale().getVisibleLogicalRange();
    setBars(buildBars(rows, tf, { kind: marketKind(metaOf(state.code)), adjusted: settings.adj }), { keepRange: true });
    if (range) chart.timeScale().setVisibleLogicalRange(range);
    return;
  }
  const bars = state.bars;
  bars[n - 1] = b;
  const time = tf.intraday ? b.time + tzOffset(b.time, tzName()) : b.time;
  candles.update({ time, open: b.open, high: b.high, low: b.low, close: b.close });
  if (state.hasVol) {
    const k = settings.volMa;
    if (state.volMaVals && n >= k) state.volMaVals[n - 1] = bars.slice(-k).reduce((a, x) => a + x.volume, 0) / k;
    state.volKinds[n - 1] = volumeKind(bars, n - 1, state.volMaVals || []);
    vol.update({ time, value: b.volume, color: volumeColor(b, state.volKinds[n - 1]) });
  }
  const mode = maMode();
  if ((mode === 'weeks' || mode === 'days') && state.maVals?.[0]?.length === n) {
    settings.maWeeks.forEach((w, j) => {
      const len = mode === 'weeks' ? w : w * perWeek();
      if (n >= len) state.maVals[j][n - 1] = bars.slice(-len).reduce((a, x) => a + x.close, 0) / len;
    });
  } else {
    state.maVals = computeMAs(bars);
  }
  [ma1, ma2].forEach((s, j) => {
    const v = state.maVals[j][n - 1];
    // none on the 15-minute chart: a lone average point there stretched the price scale and squashed the candles
    if (v != null && !state.maHidden[j] && !tf.intraday) s.update({ time, value: v });
  });
  drawings.refresh();
  if (!state.hovering) updateLegend(null);
  if (state.cmpBars) updateCompareLegend();
}
/** Every minute while streaming, pick up EODHD's newer history (fuller volume); live bars past it are kept. */
async function refreshHistory() {
  const prov = state.provider;
  const code = state.code;
  const tf = TIMEFRAMES[state.tf];
  try {
    const full = { full: wantsFull(code) };
    const [rows, d] = await Promise.all([prov.raw(code, tf.src, full), prov.raw(code, 'd', full)]);
    if (code !== state.code || (rows === state.curRows && d === state.curDaily)) return;
    state.curRows = rows;
    state.curDaily = d;
    const range = chart.timeScale().getVisibleLogicalRange();
    setBars(buildBars(tf.src === 'd' ? d : rows, tf, { kind: marketKind(metaOf(code)), adjusted: settings.adj }), { keepRange: true });
    if (range) chart.timeScale().setVisibleLogicalRange(range);
  } catch { /* next minute */ }
}

// ---------------------------------------------------------------- compare with SPY
const benchCode = () => (state.provider?.kind === 'sample' ? 'VTI.US' : 'SPY.US');
async function applyCompare() {
  const bench = benchCode();
  const btn = $('#cmpBtn');
  btn.textContent = `vs ${ticker(bench)}`;
  btn.setAttribute('aria-pressed', String(!!settings.compare));
  btn.disabled = state.code === bench;
  btn.title = state.code === bench ? `This is ${ticker(bench)}` : `Compare with ${ticker(bench)} in percent from the first bar on screen`;
  if (!settings.compare || state.code === bench || !state.bars.length) {
    state.cmpBars = null;
    state.cmpBase = null;
    cmp.setData([]);
    updateCompareLegend();
    return;
  }
  const seq = state.loadSeq;
  try {
    // as much of SPY's history as the stock's (all of it on the monthly chart or after scrolling back)
    const rows = await state.provider.raw(bench, TIMEFRAMES[state.tf].src, { full: wantsFull(state.code) });
    if (seq !== state.loadSeq) return;
    state.benchRows = rows;
    drawCompare();
  } catch (err) {
    toast(`Couldn't load ${ticker(bench)} to compare: ${err.message}`);
  }
}
function drawCompare() {
  state.cmpBars = buildBars(state.benchRows, TIMEFRAMES[state.tf], { kind: 'us', adjusted: settings.adj });
  state.cmpBase = null;
  updateCompareLegend();
}
/** SPY drawn from the symbol's price at the left edge of the screen, so the two lines start together. */
function rebaseCompare(i0, j0) {
  const key = `${i0}|${j0}|${state.cmpBars.length}|${state.bars[i0]?.close}`;
  if (state.cmpBase === key) return;
  state.cmpBase = key;
  const tf = TIMEFRAMES[state.tf];
  const tz = tzName();
  const shift = tf.intraday ? (t) => t + tzOffset(t, tz) : (t) => t;
  const b = state.cmpBars;
  const k = state.bars[i0].close / b[j0].close;
  const first = state.bars[0].time;
  cmp.setData(b.filter((x) => x.time >= first).map((x) => ({ time: shift(x.time), value: x.close * k })));
}
/** "Over the bars on screen: AAPL +12.3%, SPY +4.1%, 8.2 points ahead." */
function updateCompareLegend() {
  const el = $('#lgCmp');
  const bars = state.bars;
  const b = state.cmpBars;
  if (!b?.length || !bars.length) { el.hidden = true; return; }
  const range = chart.timeScale().getVisibleLogicalRange();
  const i0 = Math.max(0, Math.min(bars.length - 1, Math.ceil(range?.from ?? 0)));
  const start = bars[i0];
  const last = bars[bars.length - 1];
  const j0 = b.findIndex((x) => x.time >= start.time);
  if (j0 < 0) { el.hidden = true; return; }
  rebaseCompare(i0, j0);
  const sym = (last.close / start.close - 1) * 100;
  const ben = (b[b.length - 1].close / b[j0].close - 1) * 100;
  const diff = sym - ben;
  el.innerHTML = `<i style="background:${TH.bench}"></i><span>On screen: ${esc(ticker(state.code))} <b class="${dirClass(sym)}">${fmtPct(sym)}</b>,
    ${esc(ticker(benchCode()))} <b class="${dirClass(ben)}">${fmtPct(ben)}</b>,
    <b class="${dirClass(diff)}">${Math.abs(diff).toFixed(2)} pts ${diff >= 0 ? 'ahead' : 'behind'}</b></span>`;
  el.hidden = false;
}

// ---------------------------------------------------------------- your books
let bookTimer = null;
let bookLines = [];
async function loadBook({ fresh = false } = {}) {
  clearTimeout(bookTimer);
  const prov = state.provider;
  if (prov?.kind !== 'eodhd') { state.book = null; state.bookLists = []; renderSync(); return; }
  state.bookSyncing = true;
  renderSync();
  try {
    const data = await prov.get('/book', fresh ? { fresh: 1 } : {});
    if (prov !== state.provider) return;
    state.bookData = data;
    state.book = parseBooks({ ...data, splits: bookSplits });
    state.bookError = null;
    state.bookAt = Date.now() / 1000;
    if (fresh) toast('Books synced');
  } catch (err) {
    if (prov !== state.provider) return;
    const msg = err.message || String(err);
    if (/book-not-configured/.test(msg)) state.bookError = 'not-configured';
    else {
      if (state.bookError !== msg || fresh) toast(`Your books didn't load: ${msg}`);
      state.bookError = msg;
    }
  } finally {
    state.bookSyncing = false;
  }
  // One list per book (every arm the ledger has, so new arms and design changes appear on their own), and one for all.
  const books = state.book?.books || [];
  state.bookLists = books.map((b) => ({
    id: b.id, name: b.label, codes: Object.keys(b.holdings).map(codeOf), readonly: true,
  }));
  if (books.length > 1) {
    const all = [...new Set(books.flatMap((b) => Object.keys(b.holdings)))].sort().map(codeOf);
    state.bookLists.push({ id: 'book:all', name: 'All books', codes: all, readonly: true });
  }
  if (books.length) {
    const held = [...new Set(books.flatMap((b) => Object.keys(b.holdings)))].sort().map(codeOf);
    state.bookLists.push({ id: 'ext:books', name: extListName(), codes: held, readonly: true, ext: true, follows: 'your books (pre-market and after-hours moves)' });
  }
  // The first time the books arrive, open on the first one.
  if (state.bookLists.length && !store.get('books.seen', false)) {
    store.set('books.seen', true);
    state.lists.active = state.bookLists[0].id;
    saveLists();
  }
  renderSync();
  renderWatchlist();
  renderDetails();
  renderBookOverlay();
  updateLegend(null);
  $('#todayBtn').hidden = !state.book;
  $('#pfBtn').hidden = !state.book;
  pf = null;
  if ($('#pfDlg').open) openPortfolio();
  if (books.length) loadExt(); // the holdings' pre-market and after-hours prices
  $('#heatBtn').hidden = false;
  $('#earnBtn').hidden = false;
  if (todayOpen()) loadToday();
  if (activeList().readonly) pollQuotes(); else updateLiveCodes();
  bookTimer = setTimeout(loadBook, 10 * 60e3);
  loadNext({ fresh });
}
/** "Synced 2:41 pm · Sync now" under the list name, when the relay serves your books. */
function renderSync() {
  const el = $('#wlSync');
  if (!el) return;
  if (state.provider?.kind !== 'eodhd' || state.bookError === 'not-configured' || (!state.bookLists.length && !state.bookError && !state.bookSyncing)) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  const when = state.bookAt ? `Books synced ${fmtWhen(state.bookAt).split(', ')[1]}` : 'Books not synced yet';
  $('#wlSyncText').textContent = state.bookSyncing ? 'Syncing your books\u2026' : state.bookError ? "Books didn't sync" : when;
  $('#wlSyncText').title = state.bookError && state.bookError !== 'not-configured' ? state.bookError : 'From sigrunner\'s ledger on the book branch; synced every 10 minutes';
  $('#syncBtn').disabled = !!state.bookSyncing;
}
function weeklyFor(code) {
  const t = tickerOf(code);
  if (!t || !state.curDaily?.length || state.code !== code) return null;
  const held = holdingsOf(state.book, code).find((h) => h.book.kind === 'weekly');
  if (!held) return null;
  const signal = state.book.entries[t]?.signal
    || (held.lot.since ? new Date((held.lot.since - 86400) * 1000).toISOString().slice(0, 10) : null);
  return weeklyExit(splitAdjusted(state.curDaily), signal, splitAdjusted(state.benchDailyRaw));
}
/** Studio: a book line's name, by the price axis, while pointing at the line (no labels over the candles). */
function renderLineTip(p) {
  const tip = $('#lineTip');
  const lines = studio() && p?.point ? state.bookLineInfo || [] : [];
  let hit = null;
  for (const l of lines) {
    const y = candles.priceToCoordinate(l.price);
    if (y != null && Math.abs(y - p.point.y) <= 5) { hit = { l, y }; break; }
  }
  if (!hit) { tip.hidden = true; return; }
  const pr = precisionOf(state.code, hit.l.price);
  tip.innerHTML = `<i class="bk-swatch ${hit.l.style}" style="border-color:${hit.l.color}"></i>${esc(hit.l.label)} <b>${fmtNum(hit.l.price, pr)}</b>${hit.l.vsCost ? costGap(hit.l.price) : ''}`;
  tip.hidden = false;
  tip.style.top = `${Math.round(hit.y - tip.offsetHeight - 6)}px`;
}
/** Cost lines, the weekly stop and buy/sell markers for the open symbol. */
/** A tag's ground: the colour faint on the chart's ground (a solid colour, so the axis stays crisp). */
function softTag(c) {
  const hex = (x) => (/^#[0-9a-f]{6}$/i.test(x) ? x : null);
  return hex(TH.surface) && hex(c) ? mixHex(TH.surface, c, 0.2) : withAlpha(c, 0.2);
}
function renderBookOverlay() {
  if (!candles) return;
  for (const l of bookLines) candles.removePriceLine(l);
  bookLines = [];
  state.bookLineInfo = [];
  const LS = LC.LineStyle;
  const show = settings.bookLines && state.book;
  if (show) {
    for (const { book, lot } of holdingsOf(state.book, state.code)) {
      if (lot.avg) {
        const c = studio() ? TH.own : TH.muted;
        bookLines.push(candles.createPriceLine({
          price: lot.avg, color: c, lineWidth: 1, lineStyle: LS.Dotted, axisLabelVisible: true,
          axisLabelColor: studio() ? softTag(c) : c, axisLabelTextColor: studio() ? c : TH.surface,
        }));
        state.bookLineInfo.push({ label: `${book.label} cost`, price: lot.avg, color: c, style: 'dotted', title: `${book.label}: average cost of the shares held`, vsCost: true });
      }
    }
    const x = weeklyFor(state.code);
    if (x) {
      bookLines.push(candles.createPriceLine({
        price: x.stop, color: TH.down, lineWidth: 1, lineStyle: LS.Dashed, axisLabelVisible: true,
        axisLabelColor: studio() ? softTag(TH.down) : TH.down, axisLabelTextColor: studio() ? TH.down : TH.onAccent,
      }));
      state.bookLineInfo.push({ label: `Stop ${x.k}\u00d7ATR40`, price: x.stop, color: TH.down, style: 'dashed', title: `The weekly design's stop: the peak close less ${x.k} x ATR40` });
    }
  }
  if (!state.hovering && state.bars.length) updateLegend(null);
  if (!markers) return;
  const bars = state.bars;
  const tf = TIMEFRAMES[state.tf];
  if (!show || !bars.length) { markers.setMarkers([]); state.fillsAt = new Map(); earningsMarks.requestUpdate?.(); return; }
  const tz = tzName();
  const shift = tf.intraday ? (t) => t + tzOffset(t, tz) : (t) => t;
  const list = [];
  state.fillsAt = new Map(); // bar index -> the fills on that bar, for the hover card
  for (const f of fillsOf(state.book, state.code)) {
    const day = etDay(f.t);
    let i;
    if (tf.intraday) {
      i = bars.findIndex((b) => etDay(b.time) === day);
    } else {
      i = -1;
      for (let k = bars.length - 1; k >= 0; k--) if (bars[k].time <= day) { i = k; break; }
    }
    if (i < 0) continue;
    if (!state.fillsAt.has(i)) state.fillsAt.set(i, []);
    state.fillsAt.get(i).push(f);
  }
  // One marker a side a bar: B buy, + add, T trim, S sell. Hovering one shows the details.
  const symbol = (g) => (g.some((f) => f.act === 'buy') ? 'B' : g.some((f) => f.act === 'sell') ? 'S' : g[0].side === 'buy' ? '+' : 'T');
  for (const [i, fs] of state.fillsAt) {
    const time = shift(bars[i].time);
    const buys = fs.filter((f) => f.side === 'buy');
    const sells = fs.filter((f) => f.side !== 'buy');
    if (buys.length) list.push({ time, position: 'belowBar', shape: 'arrowUp', color: TH.up, text: symbol(buys) });
    if (sells.length) {
      const trimOnly = sells.every((f) => f.act === 'trim');
      list.push({ time, position: 'aboveBar', shape: 'arrowDown', color: trimOnly ? TH.amber : TH.down, text: symbol(sells) });
    }
  }
  list.sort((a, b) => a.time - b.time);
  setMarkersSafe(markers, studio() ? [] : list);
  earningsMarks.requestUpdate?.();
}
const ACT = { buy: 'Buy', add: 'Add', trim: 'Trim', sell: 'Sell' };
const ACT_SYMBOL = { buy: 'B', add: '+', trim: 'T', sell: 'S' };
/** The hover card for a fill marker: the fills on that bar, then the stock as your books hold it now. */
function fillTipHtml(fs) {
  const code = state.code;
  const q = state.quotes.get(code);
  const price = q?.price ?? state.daily?.[state.daily.length - 1]?.close ?? state.bars[state.bars.length - 1]?.close;
  const p = precisionOf(code, price || 1);
  const sh = (v) => v.toLocaleString('en-US', { maximumFractionDigits: 3 });
  let h = `<div class="ft-h"><b>${esc(ticker(code))}</b><span>${esc(fmtWhen(etDay(fs[0].t), { withTime: false }))}</span></div>`;
  for (const f of fs) {
    const part = f.act === 'trim' || f.act === 'add' ? ` ${Math.round((f.shares / f.before) * 100)}%` : '';
    h += `<div class="ft-row"><i class="ft-ic ${f.act}">${ACT_SYMBOL[f.act] || '•'}</i>
      <span>${ACT[f.act] || f.side}${part}: ${sh(f.shares)} sh @ ${fmtNum(f.price, p)}${f.split ? `<small class="ft-split">${f.split >= 1 ? `${+f.split.toFixed(3)}-for-1` : `1-for-${+(1 / f.split).toFixed(3)}`} split since; filled as ${sh(f.rawShares)} sh @ ${fmtNum(f.rawPrice, p)}</small>` : ''}</span><small>${esc(f.book)}</small></div>`;
  }
  const holds = holdingsOf(state.book, code);
  h += '<div class="ft-sub">Now</div>';
  if (!holds.length) return h + '<div class="ft-none">Not in your books</div>';
  for (const { book, lot } of holds) {
    const gainP = lot.avg && price ? (price / lot.avg - 1) * 100 : NaN;
    const avgText = lot.avg ? ` · avg ${fmtNum(lot.avg, p)}` : '';
    const valueText = price ? ` · ` + '$' + fmtNum(lot.shares * price, 2) : '';
    const gainD = lot.avg && price ? (price - lot.avg) * lot.shares : NaN;
    h += `<div class="ft-now"><b>${esc(book.label)}</b><span>${sh(lot.shares)} sh${avgText}${valueText}</span>
      <em class="ft-pl ${dirClass(gainP)}">${fmtPct(gainP)}${Number.isFinite(gainD) ? `<small>${gainD >= 0 ? '+' : '\u2212'}$${fmtNum(Math.abs(gainD), 2)}</small>` : ''}</em></div>`;
  }
  return h;
}
/**
 * The trade card for a B / + / T / S marker: on hover near the marker (not only the exact candle), and pinned by a
 * click or tap on it (the phone has no hover) until you click or tap elsewhere on the chart.
 */
let fillPin = null; // { time, side } of the marker whose card is pinned
function fillHit(point) {
  if (!point || !state.fillsAt?.size || !settings.bookLines) return null;
  // Studio: the circles on the bottom strip (a generous touch target around each)
  let near = null;
  for (const sp of earningsMarks.fillSpots) {
    const d = Math.hypot(point.x - sp.x, point.y - sp.y);
    if (d <= 16 && (!near || d < near.d)) near = { ...sp, d };
  }
  if (near && state.fillsAt.get(near.i)) {
    const all = state.fillsAt.get(near.i);
    const fs = all.filter((f) => (near.side === 'buy') === (f.side === 'buy'));
    return { i: near.i, fs: fs.length ? fs : all, d: near.d, x: near.x, y: near.y - 4, side: near.side, rail: true };
  }
  const ts = chart.timeScale();
  const tolX = Math.max(12, (ts.options().barSpacing || 7) / 2 + 4);
  let best = null;
  for (const [i, fs] of state.fillsAt) {
    const bar = state.bars[i];
    const x = ts.logicalToCoordinate(i);
    if (!bar || x == null || Math.abs(point.x - x) > tolX) continue;
    const yLow = candles.priceToCoordinate(bar.low);
    const yHigh = candles.priceToCoordinate(bar.high);
    // the arrow and its letter sit up to ~45 px from the bar
    const buy = fs.some((f) => f.side === 'buy') && yLow != null && point.y > yLow - 8 && point.y < yLow + 56;
    const sell = fs.some((f) => f.side !== 'buy') && yHigh != null && point.y < yHigh + 8 && point.y > yHigh - 56;
    if (!buy && !sell) continue;
    const d = Math.abs(point.x - x);
    if (!best || d < best.d) best = { i, fs, d, x, y: buy ? yLow + 24 : yHigh - 24, side: buy ? 'buy' : 'sell' };
  }
  return best;
}
function placeFillTip(fs, x, y) {
  const tip = $('#fillTip');
  tip.innerHTML = fillTipHtml(fs);
  tip.dataset.kind = 'fill';
  tip.hidden = false;
  const wrap = $('.chart-wrap');
  let left = x + 16;
  if (left + tip.offsetWidth > wrap.clientWidth - 72) left = x - tip.offsetWidth - 16;
  let top = y + 16;
  if (top + tip.offsetHeight > wrap.clientHeight - 8) top = y - tip.offsetHeight - 16;
  tip.style.left = `${Math.max(8, left)}px`;
  tip.style.top = `${Math.max(8, top)}px`;
}
/** The pinned card, where its marker is now (the chart may have scrolled); false if it's gone. */
function showPinnedFill() {
  if (fillPin && (fillPin.code !== state.code || fillPin.tf !== state.tf)) fillPin = null; // another stock or timeframe
  if (!fillPin || !state.fillsAt?.size) return false;
  const i = state.bars.findIndex((b) => b.time === fillPin.time);
  const fs = state.fillsAt.get(i);
  const bar = state.bars[i];
  const x = i >= 0 ? chart.timeScale().logicalToCoordinate(i) : null;
  if (!fs || !bar || x == null) { fillPin = null; return false; }
  const spot = fillPin.rail ? earningsMarks.fillSpots.find((sp) => sp.i === i && sp.side === fillPin.side) : null;
  const y = spot ? spot.y - 4 : fillPin.side === 'buy' ? candles.priceToCoordinate(bar.low) + 24 : candles.priceToCoordinate(bar.high) - 24;
  const shown = fillPin.rail ? fs.filter((f) => (fillPin.side === 'buy') === (f.side === 'buy')) : fs;
  placeFillTip(shown.length ? shown : fs, spot ? spot.x : x, y);
  return true;
}
function renderFillTip(param) {
  const tip = $('#fillTip');
  const hit = param?.logical != null ? fillHit(param.point) : null;
  if (hit) { placeFillTip(hit.fs, param.point.x, param.point.y); return; }
  if (showPinnedFill()) return;
  if (!tip.hidden && tip.dataset.kind === 'fill') tip.hidden = true;
}
function bindFillPin() {
  chart.subscribeClick((p) => {
    const hit = fillHit(p?.point);
    if (hit) {
      fillPin = { code: state.code, tf: state.tf, time: state.bars[hit.i].time, side: hit.side, rail: !!hit.rail };
      placeFillTip(hit.fs, hit.x, hit.y);
    } else if (fillPin) {
      fillPin = null;
      const tip = $('#fillTip');
      if (tip.dataset.kind === 'fill') tip.hidden = true;
    }
  });
  // the chart scrolled or zoomed: the card follows its marker
  chart.timeScale().subscribeVisibleLogicalRangeChange(() => { if (fillPin && !showPinnedFill()) { const tip = $('#fillTip'); if (tip.dataset.kind === 'fill') tip.hidden = true; } });
}
/** The "In your books" block of the details panel. */
// ---------------------------------------------------------------- a position's trend (Details, In your books)
/**
 * The return on the money in a position, day by day since its first fill (the average cost steps at each fill, as
 * the book counts it), with SPY from its open that first day as a dashed line, and the fills as lettered markers:
 * B buy, + add, T trim, S sell. Press and drag (or hover, on the desktop) to read any day.
 */
const posSeries = [];
let posScrub = null; // { k, j } while reading a day
let posRows = { code: null, src: null, rows: null };
function posTrend(book, lot, price, spyRows, spyNow, gainP, spyP) {
  const t = tickerOf(state.code);
  if (!lot.since || !state.curDaily?.length || !Number.isFinite(gainP)) return '';
  // closes with splits taken out (not dividends), as the fills are
  if (posRows.code !== state.code || posRows.src !== state.curDaily) posRows = { code: state.code, src: state.curDaily, rows: buildBars(state.curDaily, TIMEFRAMES.D, { kind: 'us', adjusted: false }) };
  const d0 = etDay(lot.since);
  const today = etDay(Date.now() / 1000);
  const rows = posRows.rows.filter((r) => r.time >= d0 && r.time < today);
  const fills = (book.fills[t] || []).filter((f) => etDay(f.t) >= d0).sort((a, b) => a.t - b.t);
  if (!fills.length) return '';
  const s0 = spyRows?.find((x) => x.time >= d0);
  let si = 0, sh = 0, cost = 0, k = 0;
  const pts = [];
  const step = (time, close, spyClose) => {
    while (k < fills.length && etDay(fills[k].t) <= time) {
      const f = fills[k++];
      if (f.side === 'buy') { sh += f.shares; cost += f.shares * f.price; } else if (sh > 0) { cost -= cost * Math.min(1, f.shares / sh); sh -= f.shares; }
    }
    if (!(sh > 1e-9) || !(cost > 0)) return;
    pts.push({ time, ret: (close / (cost / sh) - 1) * 100, spy: s0 && Number.isFinite(spyClose) ? (spyClose / s0.open - 1) * 100 : null });
  };
  for (const r of rows) {
    while (spyRows && si < spyRows.length - 1 && spyRows[si + 1].time <= r.time) si++;
    step(r.time, r.close, spyRows?.[si]?.time <= r.time ? spyRows[si].close : NaN);
  }
  // now: the card's own figures, so the line ends where the card says
  pts.push({ time: today, ret: gainP, spy: Number.isFinite(spyP) ? spyP : null, now: true });
  if (pts.length < 2) return '';
  const W = 300, H = 64;
  const vals = [0, ...pts.map((p) => p.ret), ...pts.filter((p) => p.spy != null).map((p) => p.spy)];
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (hi - lo < 1) { lo -= 0.5; hi += 0.5; }
  const X = (j) => (j / (pts.length - 1)) * W;
  const Y = (v) => 7 + (1 - (v - lo) / (hi - lo)) * (H - 14);
  const xy = (j, v) => `${X(j).toFixed(1)},${Y(v).toFixed(1)}`;
  const line = pts.map((p, j) => `${j ? 'L' : 'M'}${xy(j, p.ret)}`).join('');
  let sline = '';
  pts.forEach((p, j) => { if (p.spy != null) sline += `${j && pts[j - 1].spy != null ? 'L' : 'M'}${xy(j, p.spy)}`; });
  const z = Y(0).toFixed(1);
  const key = posSeries.length;
  const id = `pg${key}`;
  posSeries.push({ pts, label: book.label, lo, hi, H });
  const ix = (f) => pts.findIndex((p) => p.time >= etDay(f.t));
  const marks = fills.map((f) => {
    const j = ix(f);
    if (j < 0) return '';
    const lbl = { buy: 'B', add: '+', trim: 'T', sell: 'S' }[f.act] || (f.side === 'buy' ? 'B' : 'S');
    const what = { buy: 'Bought', add: 'Added', trim: 'Trimmed', sell: 'Sold' }[f.act] || 'Fill';
    return `<i class="pg-m ${f.side === 'buy' ? 'b' : 's'}" style="left:${(X(j) / W * 100).toFixed(2)}%;top:${Y(pts[j].ret).toFixed(1)}px" title="${esc(`${what} ${+f.shares.toFixed(3)} at ${fmtNum(f.price, 2)}, ${fmtWhen(etDay(f.t), { withTime: false })}`)}">${lbl}</i>`;
  }).join('');
  const days = pts.length - 1;
  return `<div class="pg" data-pg="${key}">
    <div class="pg-plot"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="height:${H}px" aria-hidden="true">
      <defs><clipPath id="${id}u"><rect x="0" y="-10" width="${W}" height="${+z + 10}"/></clipPath><clipPath id="${id}d"><rect x="0" y="${z}" width="${W}" height="${H - z + 10}"/></clipPath></defs>
      <path d="${line}L${W},${z}L0,${z}Z" class="pg-a up" clip-path="url(#${id}u)"/><path d="${line}L${W},${z}L0,${z}Z" class="pg-a down" clip-path="url(#${id}d)"/>
      <line x1="0" x2="${W}" y1="${z}" y2="${z}" class="pg-z"/>
      ${sline ? `<path d="${sline}" class="pg-spy"/>` : ''}
      <path d="${line}" class="pg-l up" clip-path="url(#${id}u)"/><path d="${line}" class="pg-l down" clip-path="url(#${id}d)"/>
    </svg>${marks}<span class="pg-x" hidden></span><span class="pg-dot" hidden></span></div>
    <div class="pg-ax"><span>${esc(new Date(d0 * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(new Date(d0 * 1000).getUTCFullYear() !== new Date().getUTCFullYear() ? { year: 'numeric' } : {}), timeZone: 'UTC' }))}</span><span>${days} trading day${days === 1 ? '' : 's'}</span><span>Today</span></div>
    <div class="pg-key" data-key="${key}">${posKey(posSeries[key], pts.length - 1)}</div></div>`;
}
function posKey(s, j) {
  const p = s.pts[j];
  const pc = (v) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}%`;
  const when = p.now ? '' : `<b>${esc(fmtWhen(p.time, { withTime: false }))}</b>`;
  return `${when}<span><i class="${dirClass(p.ret)}"></i>${esc(s.label)} <em class="${dirClass(p.ret)}">${pc(p.ret)}</em></span>${p.spy != null ? `<span><i class="d"></i>SPY ${pc(p.spy)}</span>` : ''}`;
}
function posShow(el, j) {
  const k = +el.dataset.pg;
  const s = posSeries[k];
  if (!s) return;
  const n = s.pts.length;
  j = Math.max(0, Math.min(n - 1, j));
  const x = `${(j / (n - 1)) * 100}%`;
  const y = 7 + (1 - (s.pts[j].ret - s.lo) / (s.hi - s.lo)) * (s.H - 14);
  const xl = el.querySelector('.pg-x');
  const dot = el.querySelector('.pg-dot');
  xl.hidden = dot.hidden = false;
  xl.style.left = dot.style.left = x;
  dot.style.top = `${y}px`;
  dot.className = `pg-dot ${dirClass(s.pts[j].ret)}`;
  el.querySelector('.pg-key').innerHTML = posKey(s, j);
  el.classList.add('reading');
  posScrub = { k, j };
}
function posHide(el) {
  const k = +el.dataset.pg;
  el.querySelector('.pg-x').hidden = el.querySelector('.pg-dot').hidden = true;
  el.classList.remove('reading');
  if (posSeries[k]) el.querySelector('.pg-key').innerHTML = posKey(posSeries[k], posSeries[k].pts.length - 1);
  posScrub = null;
}
function bindPosTrend() {
  const box = $('#details');
  const at = (el, e) => {
    const r = el.querySelector('.pg-plot').getBoundingClientRect();
    const s = posSeries[+el.dataset.pg];
    return Math.round(((e.clientX - r.left) / r.width) * (s.pts.length - 1));
  };
  let held = null;
  box.addEventListener('pointerdown', (e) => {
    const el = e.target.closest('.pg');
    if (!el || !e.target.closest('.pg-plot')) return;
    held = el;
    posShow(el, at(el, e));
  });
  box.addEventListener('pointermove', (e) => {
    if (held && !held.isConnected) held = box.querySelector(`.pg[data-pg="${held.dataset.pg}"]`); // redrawn by a new price
    const el = held || (e.pointerType === 'mouse' ? e.target.closest('.pg') : null);
    if (el) posShow(el, at(el, e));
  });
  const up = () => {
    if (held && !held.isConnected) held = box.querySelector(`.pg[data-pg="${held.dataset.pg}"]`);
    if (held) posHide(held);
    held = null;
    posScrub = null;
  };
  box.addEventListener('pointerup', up);
  box.addEventListener('pointercancel', up);
  box.addEventListener('pointerout', (e) => { const el = e.target.closest('.pg'); if (el && !held && e.pointerType === 'mouse' && !el.contains(e.relatedTarget)) posHide(el); });
  // dragging along the line reads it, not the page scrolling sideways
  box.addEventListener('touchmove', (e) => { if (held) e.preventDefault(); }, { passive: false });
}

function bookHtml(price, p) {
  const holds = holdingsOf(state.book, state.code);
  if (!holds.length || !Number.isFinite(price)) return '';
  const spyRows = state.benchDailyRaw;
  const spyNow = state.quotes.get(benchCode())?.price ?? spyRows?.[spyRows.length - 1]?.close;
  const stat = (k, v, cls = '', title = '') => `<div class="st"${title ? ` title="${esc(title)}"` : ''}><dt>${k}</dt><dd class="${cls}">${v}</dd></div>`;
  let h = '<div class="dt-block"><div class="dt-lbl">In your books</div>';
  for (const { book, lot } of holds) {
    const value = lot.shares * price;
    const gain = lot.avg ? (price - lot.avg) * lot.shares : NaN;
    const gainP = lot.avg ? (price / lot.avg - 1) * 100 : NaN;
    let spyP = NaN;
    if (lot.since && spyRows?.length && Number.isFinite(spyNow)) {
      const r = spyRows.find((x) => x.time >= etDay(lot.since));
      if (r) spyP = (spyNow / r.open - 1) * 100;
    }
    const vs = gainP - spyP;
    const where = book.label !== book.arm ? `${book.kind} \u00b7 ${book.arm}` : book.kind;
    // profit or loss at a glance: a coloured edge, the P&L large and tinted, and SPY in words
    const pl = Number.isFinite(gain) ? (gain >= 0 ? 'win' : 'loss') : '';
    const money = (v) => `${v >= 0 ? '+' : '\u2212'}$${fmtNum(Math.abs(v), 2)}`;
    const verdict = Number.isFinite(vs)
      ? `<div class="bk-vs ${dirClass(vs)}" title="SPY from its open on the day of the first fill to now">${vs >= 0 ? 'Ahead of' : 'Behind'} SPY by ${Math.abs(vs).toFixed(2)} pts <span>SPY ${fmtPct(spyP)} over the same days</span></div>`
      : '';
    h += `<div class="bk ${pl}"><div class="bk-h"><div class="bk-id"><b>${esc(book.label)}</b><span>${esc(where)}${lot.since ? ` \u00b7 since ${esc(fmtWhen(etDay(lot.since), { withTime: false }))}` : ''}</span></div>
      ${Number.isFinite(gain) ? `<div class="bk-pl ${pl}" title="${gain >= 0 ? 'Profit' : 'Loss'} on the shares held, against their average cost"><b>${money(gain)}</b><span>${fmtPct(gainP)}</span></div>` : ''}</div>
      ${posTrend(book, lot, price, spyRows, spyNow, gainP, spyP)}${verdict}<dl class="stats">
      ${stat('Shares', lot.shares.toLocaleString('en-US', { maximumFractionDigits: 3 }))}
      ${stat('Average cost', lot.avg ? fmtNum(lot.avg, p) : '\u2014')}
      ${stat('Value', '$' + fmtNum(value, 2))}`;
    if (book.kind === 'weekly') {
      const x = weeklyFor(state.code);
      if (x) {
        const away = (x.stop / price - 1) * 100;
        const ok = x.mad != null && x.spyMad != null ? x.mad >= x.spyMad : null;
        h += `
      ${stat('Stop', `${fmtNum(x.stop, p)} <small>${fmtPct(away)}</small>`, 'down', 'Highest close since the fill, less the stop width')}
      ${stat('Stop width', `${x.k} \u00d7 ATR40 <small>${fmtNum(x.atr, p)}</small>`, '', x.blownAt ? `Tightened from 12.5 after a close 30% above its 50-day average on ${fmtWhen(x.blownAt, { withTime: false })}` : '12.5, tightening to 6 after a close 30% above the 50-day average')}
      ${stat('Highest close since fill', fmtNum(x.peak, p))}
      ${stat('Momentum vs SPY', x.mad != null && x.spyMad != null ? `${x.mad.toFixed(3)} <small>SPY ${x.spyMad.toFixed(3)}</small>` : '\u2014', ok == null ? '' : ok ? 'up' : 'down', '10-week over 40-week average; the design sells a holding whose momentum is below SPY\'s')}`;
      }
      const design = state.book.design;
      h += '</dl><p class="bk-note">Checked at each Friday close: sold if it closes below the stop or its momentum falls under SPY\'s.</p>';
      if (design && !STOP_DESIGNS.has(design)) {
        h += `<p class="bk-note warn">The weekly design is now ${esc(design)}. The stop shown follows W13-GB's rules and may not be the one sigrunner uses.</p>`;
      }
      h += '</div>';
    } else {
      h += '</dl></div>';
    }
  }
  return h + '</div>';
}

// ---------------------------------------------------------------- coming up: next in line, screener, earnings
const HOUR = { bmo: 'before the open', amc: 'after the close', dmh: 'during the day' };
let nextAt = 0;
async function loadNext({ fresh = false } = {}) {
  const prov = state.provider;
  if (prov?.kind !== 'eodhd' || state.bookError === 'not-configured') return;
  if (!fresh && state.next && Date.now() - nextAt < 30 * 60e3) { buildNextLists(); return; }
  try {
    const data = await prov.get('/next', fresh ? { fresh: 1 } : {});
    if (prov !== state.provider) return;
    state.next = data;
    nextAt = Date.now();
  } catch (err) {
    if (!/book-not-configured/.test(err.message)) toast(`"Coming up" didn't load: ${err.message}`);
    return;
  }
  buildNextLists();
  loadTrend();
  loadEarnings();
}
const fmtDate = (d) => fmtWhen(Date.parse(d + 'T12:00:00Z') / 1000, { withTime: false, tz: 'UTC' });
function buildNextLists() {
  const data = state.next;
  if (!data) return;
  const weekly = state.book?.books.find((b) => b.kind === 'weekly');
  const lists = [];
  const n = weekly ? nextInLine(data, Object.keys(weekly.holdings)) : null;
  if (n) {
    for (const i of n.items) if (trend63.has(i.ticker)) i.trend = trend63.get(i.ticker);
    const notes = {};
    const order = [...n.items.filter((i) => !i.reason && !(i.trend <= 0)), ...n.items.filter((i) => i.reason || i.trend <= 0)];
    for (const i of n.items) {
      const move = rankMove(i.rank, i.prevRank);
      const trendWhy = Number.isFinite(i.trend) && i.trend <= 0 ? `63–21 return ${fmtPct(i.trend)} (needs above 0)` : null;
      const why = i.reason || trendWhy;
      notes[codeOf(i.ticker)] = {
        badge: `#${i.rank}${move ? ' ' + move : ''}`, badgeClass: move.startsWith('↑') ? 'up' : move.startsWith('↓') ? 'down' : '',
        dim: !!why,
        title: `${i.ticker}: engine rank ${i.rank} at the ${fmtDate(n.signal)} signal`
          + (i.prevRank != null ? ` (${i.prevRank} the week before)` : " (it wasn't eligible the week before)")
          + (i.sector ? ` · ${i.sector}` : '')
          + (Number.isFinite(i.trend) ? ` · 63–21 return ${fmtPct(i.trend)}` : '')
          + (why ? `\nHeld back: ${why}` : `\nWould be bought if a place opens at the next signal`),
      };
    }
    lists.push({
      id: 'next:design', name: `Next in line: ${weekly.label}`, codes: order.map((i) => codeOf(i.ticker)), readonly: true, notes,
    });
  }
  const sc = parseScreener(data.screener);
  const prevSc = parseScreener(data.screenerPrev);
  const before = new Set([...prevSc.shortlist, ...prevSc.watch].map((x) => x.ticker));
  if (sc.shortlist.length || sc.watch.length) {
    const notes = {};
    const add = (x, part) => {
      notes[codeOf(x.ticker)] = {
        badge: `${part === 'shortlist' ? 'S' : 'W'}${data.screenerPrev && !before.has(x.ticker) ? ' new' : ''}`,
        badgeClass: part === 'shortlist' ? 'up' : '',
        title: `${x.ticker} · ${x.sector} · ${part === 'shortlist' ? 'shortlist: passes every rule' : 'watch: passes all but the volume test'}`
          + `\nRS score ${x.rs}${x.rsHi ? ' (RS at a 52-week high)' : ''} · 3M ${x.m3} · 6M ${x.m6}`
          + `\nFrom 52-week high ${x.fromHigh} · vs 50-day ${x.vs50} · week volume ${x.wkVol} · $${x.dollarVolM}M a day`,
      };
    };
    sc.shortlist.forEach((x) => add(x, 'shortlist'));
    sc.watch.forEach((x) => add(x, 'watch'));
    lists.push({
      id: 'next:screener', name: `Screener ${fmtDate(data.screenerDate)}`,
      codes: [...sc.shortlist, ...sc.watch].map((x) => codeOf(x.ticker)), readonly: true, notes,
    });
  }
  state.nextLists = lists;
  state.nextInLine = n;
  renderWatchlist();
  if (activeList().id?.startsWith('next:')) pollQuotes();
}
/** The 63-21 return of each candidate not otherwise held back (one daily-price request each, cached). */
const trend63 = new Map();
async function loadTrend() {
  const todo = (state.nextInLine?.items || []).filter((i) => !i.reason && !trend63.has(i.ticker));
  for (const i of todo) {
    try {
      trend63.set(i.ticker, return63to21(await state.provider.raw(codeOf(i.ticker), 'd')));
    } catch {
      trend63.set(i.ticker, NaN);
    }
  }
  if (todo.length) buildNextLists();
}
let earningsAt = 0;
/** Upcoming earnings dates (Finnhub, through the relay) for your books, the "Coming up" lists and the open list. */
let earningsLoading = false;
/**
 * Every company's earnings dates for the next 120 days, in 10-day slices (Finnhub caps one answer at 1,500 dates):
 * about 12 Finnhub calls in all, cached by the relay for 6 hours, rather than one call a symbol.
 */
async function loadEarnings() {
  const prov = state.provider;
  if (prov?.kind !== 'eodhd' || earningsLoading) return;
  if (earningsAt && Date.now() - earningsAt < 6 * 3600e3) return;
  earningsLoading = true;
  const day = (k) => new Date(Date.now() + k * 86400e3).toISOString().slice(0, 10);
  const today = day(0);
  let all = null;
  const kept = store.get('earningsCal', null); // kept in this browser for 6 hours
  if (kept && Date.now() - kept.at < 6 * 3600e3) all = kept.rows;
  let ok = true;
  if (!all) {
    all = [];
    // the last 45 days (for past reports' revenue estimates) and the next 120, 10 days at a time:
    // Finnhub caps one answer at 1,500 dates
    for (let k = -45; k < 120; k += 10) {
      try {
        const r = await prov.finnhub('/earnings', { from: day(k), to: day(Math.min(k + 9, 119)) });
        for (const e of r.earningsCalendar || []) {
          all.push({ symbol: e.symbol, date: e.date, hour: e.hour || '', epsEstimate: e.epsEstimate, epsActual: e.epsActual,
            revenueEstimate: e.revenueEstimate, revenueActual: e.revenueActual, quarter: e.quarter, year: e.year });
        }
      } catch {
        ok = false; // no Finnhub key, or its limit: keep what came, try again later
        break;
      }
    }
    if (ok) store.set('earningsCal', { at: Date.now(), rows: keepEarnRows(all) });
  }
  earningsLoading = false;
  if (prov !== state.provider) return;
  earnRows = all;
  applyEarnings();
  if (ok) earningsAt = Date.now();
  if (!nearTimer) nearTimer = setInterval(refreshNearEarnings, 30 * 60e3);
  loadDateNews();
}
let earnRows = [];
let nearTimer = null;
/**
 * What's kept of the calendar in the browser: the S&P 500 and 400, every list, your holdings and recent stocks
 * (about 0.2 MB of the 1.4 MB Finnhub sends for every company). Any other stock fetches its own dates when opened.
 */
function earnUniverse() {
  const set = new Set();
  for (const w of ['sp500', 'sp400']) for (const t of Object.keys(store.get('index.' + w, null)?.members || {})) set.add(t);
  for (const l of state.lists?.lists || []) for (const c of l.codes || []) if (c.endsWith('.US')) set.add(ticker(c));
  for (const c of holdingCodes()) set.add(ticker(c));
  for (const c of store.get('recent.' + (state.provider?.kind || 'eodhd'), [])) if (c.endsWith('.US')) set.add(ticker(c));
  return set;
}
function keepEarnRows(rows) {
  const u = earnUniverse();
  return u.size > 50 ? rows.filter((e) => u.has(String(e.symbol).replace(/\./g, '-'))) : rows; // no members yet: all of it
}
const earnAsked = new Set();
/**
 * Once a session, a minute in: what the browser holds past its use. Each stock's earnings results and quarterly EPS
 * past their day, quotes kept for lists that are gone, the pre-market copy of earlier days. Your settings, lists,
 * drawings and books are never touched.
 */
function tidyStorage() {
  const now = Date.now();
  const ids = new Set((state.lists?.lists || []).map((l) => l.id));
  let n = 0;
  for (const k of store.keys()) {
    const v = /^(results|epsq|sweep)\./.test(k) ? store.get(k, null) : null;
    const old = (k.startsWith('results.') && (!v?.at || now - v.at > 24 * 3600e3))
      || (k.startsWith('epsq.') && (!v?.at || now - v.at > 7 * 86400e3))
      || (k.startsWith('sweep.') && (!ids.has(k.slice(6)) || !v?.at || now - v.at > 3 * 86400e3))
      || (k === 'extPre' && store.get('extPre', null)?.date !== etParts(now).date);
    if (old) { store.remove(k); n++; }
  }
  return n;
}
/** A stock outside what's kept, opened (from search): its own dates from Finnhub, once a session. */
async function ensureEarnings(code) {
  const prov = state.provider;
  if (prov?.kind !== 'eodhd' || !code?.endsWith('.US') || !state.earningsReady || state.earnings.has(code) || earnAsked.has(code)) return;
  earnAsked.add(code);
  const day = (k) => new Date(Date.now() + k * 86400e3).toISOString().slice(0, 10);
  try {
    const r = await prov.finnhub('/earnings', { symbol: ticker(code).replace(/-/g, '.'), from: day(-45), to: day(119) });
    const rows = (r.earningsCalendar || []).map((e) => ({ symbol: e.symbol, date: e.date, hour: e.hour || '', epsEstimate: e.epsEstimate, epsActual: e.epsActual,
      revenueEstimate: e.revenueEstimate, revenueActual: e.revenueActual, quarter: e.quarter, year: e.year }));
    if (!rows.length || prov !== state.provider) return;
    earnRows = [...earnRows.filter((e) => e.symbol !== rows[0].symbol), ...rows];
    const kept = store.get('earningsCal', null);
    if (kept) store.set('earningsCal', { ...kept, rows: [...kept.rows.filter((e) => e.symbol !== rows[0].symbol), ...rows] });
    applyEarnings();
  } catch { /* the line says none; the next session asks again */ }
}
/** The calendar rows into the page's maps: the next date per stock (a company's own notice of it overrides), and the past. */
function applyEarnings() {
  const all = earnRows;
  const today = new Date().toISOString().slice(0, 10);
  const next = new Map();
  const past = new Map();
  for (const e of all) {
    const code = codeOf(e.symbol);
    if (e.date < today) {
      if (!past.has(code)) past.set(code, []);
      past.get(code).push(e);
      continue;
    }
    const cur = next.get(code);
    if (!cur || e.date < cur.date) next.set(code, e);
  }
  // the company's own notice in the news: the same date is confirmed; another date within a month replaces it
  for (const [code, n] of dateNews) {
    if (!n?.date || n.date < today || !aboutCompany(code, n.headline)) continue;
    const e = next.get(code);
    if (!e) { if (n.inHeadline && daysUntil(n.date) <= 75) next.set(code, { symbol: ticker(code), date: n.date, hour: n.when || '', confirmed: true, news: n }); continue; }
    const apart = Math.abs(daysUntil(n.date) - daysUntil(e.date));
    if (apart === 0) next.set(code, { ...e, hour: e.hour || n.when || '', confirmed: true, news: n });
    else if (apart <= 30 && n.inHeadline) next.set(code, { ...e, date: n.date, hour: n.when || '', moved: e.date, confirmed: true, news: n });
  }
  state.earnings = next;
  state.earningsPast = past;
  if (state.code && !next.has(state.code)) setTimeout(() => ensureEarnings(state.code), 0); // opened before the calendar came
  if (state.viewAuto && state.bars.length && !TIMEFRAMES[state.tf].intraday) applyVisibleRange(); // room for the date
  state.earningsReady = true;
  renderWatchlist();
  renderDetails();
  earningsMarks.requestUpdate?.();
}
/**
 * Every 30 minutes (while the page is on screen): the calendar from 2 days ago to 4 days ahead again, so a date set or
 * moved this week and the results reported today show within the half hour. A report that just came in reloads that
 * stock's past results.
 */
async function refreshNearEarnings() {
  const prov = state.provider;
  if (prov?.kind !== 'eodhd' || !earnRows.length) return;
  if (away()) { missed.add(refreshNearEarnings); return; }
  const day = (k) => new Date(Date.now() + k * 86400e3).toISOString().slice(0, 10);
  const from = day(-2);
  const to = day(4);
  let fresh;
  try {
    const r = await prov.finnhub('/earnings', { from, to });
    fresh = (r.earningsCalendar || []).map((e) => ({ symbol: e.symbol, date: e.date, hour: e.hour || '', epsEstimate: e.epsEstimate, epsActual: e.epsActual,
      revenueEstimate: e.revenueEstimate, revenueActual: e.revenueActual, quarter: e.quarter, year: e.year }));
  } catch { return; }
  if (prov !== state.provider) return;
  const before = new Map(earnRows.filter((e) => e.date >= from && e.date <= to).map((e) => [e.symbol + '|' + e.date, e]));
  earnRows = [...earnRows.filter((e) => e.date < from || e.date > to), ...fresh];
  store.set('earningsCal', { at: store.get('earningsCal', {}).at || Date.now(), rows: keepEarnRows(earnRows) });
  for (const e of fresh) {
    const old = before.get(e.symbol + '|' + e.date);
    if (e.epsActual == null || old?.epsActual != null) continue;
    const code = codeOf(e.symbol); // just reported: its results again
    state.results.delete(code);
    store.set('results.' + code, null);
    if (code === state.code) loadResults(code);
  }
  applyEarnings();
  loadDateNews();
}
/** The headline names the company (a stock's news also carries other companies' stories): its name's first word, or its ticker. */
function aboutCompany(code, headline) {
  const h = String(headline || '').toLowerCase();
  const word = String(metaOf(code).name || '').replace(/^the\s+/i, '').split(/[\s,.]+/)[0].toLowerCase();
  return (word.length >= 3 && h.includes(word)) || new RegExp(`\\b${ticker(code).toLowerCase()}\\b`).test(h);
}
/** code -> the company's own notice of its next results date, from its news: { date, when, headline, source, url, at }. */
const dateNews = new Map(Object.entries(store.get('dateNews', {})).map(([c, v]) => [c, v]));
let dateNewsBusy = false;
/**
 * Each stock in the open list and your books that reports within 30 days: its news searched for the company's notice
 * of the date, every 12 hours (one Finnhub call each, spaced out). Confirms the calendar's date, or moves it.
 */
async function loadDateNews() {
  const prov = state.provider;
  if (prov?.kind !== 'eodhd' || dateNewsBusy || !state.earningsReady) return;
  if (away()) { missed.add(loadDateNews); return; }
  const codes = [...new Set([...(activeList()?.codes || []), ...holdingCodes()])].filter((c) => {
    if (!c.endsWith('.US')) return false;
    const e = state.earnings.get(c);
    const d = e ? daysUntil(e.moved || e.date) : NaN;
    const n = dateNews.get(c);
    return d >= 0 && d <= 30 && !(n && Date.now() - n.checked < 12 * 3600e3);
  }).slice(0, 25);
  if (!codes.length) return;
  dateNewsBusy = true;
  try {
    for (const code of codes) {
      let n;
      try { n = await prov.finnhub('/datenews', { symbol: ticker(code) }, { slow: true }); } catch { break; } // Finnhub's limit: later
      if (prov !== state.provider) return;
      dateNews.set(code, { ...(n?.date ? n : {}), checked: Date.now() });
    }
    const keep = {};
    for (const [c, v] of dateNews) if (Date.now() - v.checked < 3 * 86400e3) keep[c] = v;
    store.set('dateNews', keep);
  } finally {
    dateNewsBusy = false;
  }
  applyEarnings();
}
const daysUntil = (date) => Math.round((Date.parse(date + 'T00:00:00Z') - Date.parse(new Date().toISOString().slice(0, 10) + 'T00:00:00Z')) / 86400e3);
function earningsBadge(code) {
  const e = state.earnings.get(code);
  if (!e) return '';
  const d = daysUntil(e.date);
  if (d < 0 || d > 7) return '';
  return `<span class="wl-earn${e.moved ? ' moved' : ''}" title="Earnings ${esc(fmtDate(e.date))}${HOUR[e.hour] ? ', ' + HOUR[e.hour] : ''}${e.moved ? `, moved from ${esc(fmtDate(e.moved))}` : e.confirmed ? ', confirmed by the company' : ''}">E ${d === 0 ? 'today' : d + 'd'}${e.confirmed ? ' \u2713' : ''}</span>`;
}
function earningsLine(code) {
  if (state.provider?.kind !== 'eodhd' || !code.endsWith('.US')) return '';
  if (!state.earningsReady) return '';
  if (!state.earnings.has(code)) return '<div class="dt-upd">No earnings date in the next 4 months</div>';
  const e = state.earnings.get(code);
  const d = daysUntil(e.date);
  const when = d === 0 ? 'today' : d === 1 ? 'tomorrow' : `in ${d} days`;
  const src = e.news ? ` title="${esc(`${e.news.headline}${e.news.source ? ` (${e.news.source})` : ''}`)}"` : '';
  const note = e.moved ? ` <em class="moved"${src}>\u00b7 moved from ${esc(fmtDate(e.moved))}</em>` : e.confirmed ? ` <em${src}>\u00b7 confirmed</em>` : '';
  return `<div class="dt-earn${d <= 7 ? ' soon' : ''}"><b>E</b><span>Earnings ${esc(fmtDate(e.date))}${HOUR[e.hour] ? `, ${HOUR[e.hour]}` : ''} <i>\u00b7 ${when}</i>${note}</span></div>`;
}
/**
 * The 15-minute chart's sessions: pre-market and after hours as soft bands behind the candles and the volume, as on
 * TradingView, and the overnight session's bars (8 pm to 4 am ET) in a deeper band. runs: [[first bar, last bar,
 * 'pre' | 'post' | 'night'], ...] by bar index.
 */
const sessionShade = {
  runs: [],
  updates: [],
  attach(series) { for (const x of series) x.attachPrimitive(this.view(x)); },
  view() {
    const self = this;
    const pane = {
      zOrder: () => 'bottom',
      renderer: () => ({
        draw(target) {
          if (!self.runs.length) return;
          const ts = chart.timeScale();
          target.useBitmapCoordinateSpace(({ context: c, horizontalPixelRatio: hr, bitmapSize }) => {
            for (const [a, b, kind] of self.runs) {
              const xa = ts.logicalToCoordinate(a);
              const xb = ts.logicalToCoordinate(b);
              if (xa == null || xb == null) continue;
              const half = ((ts.logicalToCoordinate(a + 1) ?? xa + 6) - xa) / 2;
              const l = Math.round((xa - half) * hr);
              const r = Math.round((xb + half) * hr);
              if (r < 0 || l > bitmapSize.width) continue;
              c.fillStyle = kind === 'pre' ? TH.shadePre : kind === 'night' ? TH.shadeNight : TH.shadePost;
              c.fillRect(l, 0, r - l, bitmapSize.height);
            }
          });
        },
      }),
    };
    return {
      attached: ({ requestUpdate }) => { self.updates.push(requestUpdate); },
      detached: () => {},
      updateAllViews() {},
      paneViews: () => [pane],
    };
  },
  set(runs) { this.runs = runs; for (const u of this.updates) u?.(); },
};
/** Each run of pre-market or after-hours bars (New York time; 1 pm closes on early-close days). */
function shadeRuns(bars) {
  const runs = [];
  bars.forEach((b, i) => {
    const e = etParts(b.time * 1000);
    const close = isEarlyClose(e.date) ? 780 : 960;
    const kind = (e.mins >= 1200 || e.mins < 240) ? 'night' : e.mins < 570 ? 'pre' : e.mins >= close ? 'post' : null;
    const last = runs[runs.length - 1];
    if (!kind) return;
    if (last && last[2] === kind && last[1] === i - 1) last[1] = i; else runs.push([i, i, kind]);
  });
  return runs;
}
/** The next earnings date as a marker on the chart's time axis (past the last bar when it's still ahead). */
const earningsMarks = {
  view: null,
  attached({ requestUpdate }) { this.requestUpdate = requestUpdate; },
  detached() { this.requestUpdate = null; },
  updateAllViews() {},
  paneViews() {
    this.view ||= { zOrder: () => 'top', renderer: () => ({ draw: (target) => target.useMediaCoordinateSpace((s) => this.draw(s.context, s.mediaSize)) }) };
    return [this.view];
  },
  spots: [],
  newsSpots: [],
  fillSpots: [], // Studio: the B / + / T / S circles on the bottom strip, for a click or hover
  /** Studio: an N above the strip on each session with news that matters (blue: results; amber: an event; gray: other). */
  drawNews(ctx, size) {
    this.newsSpots = [];
    const list = stockNews.get(state.code)?.list;
    if (!list?.length || TIMEFRAMES[state.tf].intraday) return;
    const ts = chart.timeScale();
    // which bars have news: worked out again only when the stories, the bars or the history change (not while panning)
    const key = [state.code, state.tf, list.length, state.bars.length, state.bars[0]?.time, state.curDaily?.length].join('|');
    if (this.newsKey !== key) {
      this.newsKey = key;
      this.newsBars = new Map();
      for (const x of list) {
        if (!importantNews(x)) continue;
        const i = newsBar(x.t);
        if (i >= 0) this.newsBars.set(i, Math.max(this.newsBars.get(i) || 0, x.rank));
      }
    }
    const byBar = this.newsBars;
    const cy = size.height - 12 - 14 - 13;
    ctx.save();
    for (const [i, rank] of byBar) {
      const x = ts.logicalToCoordinate(i);
      if (x == null || x < -10 || x > size.width + 10) continue;
      const sel = state.newsBar === i;
      const color = rank >= 5 ? TH.accent : rank >= 4 ? TH.amber : TH.faint;
      ctx.beginPath();
      ctx.arc(x, cy, 8, 0, Math.PI * 2);
      ctx.fillStyle = sel ? color : TH.surface;
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.25;
      ctx.stroke();
      ctx.fillStyle = sel ? TH.surface : color;
      ctx.font = `650 9.5px ${TH.fontNum}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('N', x, cy + 0.5);
      this.newsSpots.push({ x, y: cy, i });
    }
    ctx.restore();
  },
  /** Studio: one strip along the bottom of the price pane: breakouts (a ring), your fills (filled: bought; ring: sold). */
  drawRail(ctx, size) {
    const ts = chart.timeScale();
    const cy = size.height - 12;
    ctx.save();
    ctx.strokeStyle = TH.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(cy - 14) + 0.5);
    ctx.lineTo(size.width, Math.round(cy - 14) + 0.5);
    ctx.stroke();
    const glyph = (x, text, fill, stroke, color) => {
      ctx.beginPath();
      ctx.arc(x, cy, 8.5, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
      if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 1.25; ctx.stroke(); }
      ctx.fillStyle = color;
      ctx.font = `600 10px ${TH.fontNum}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, x, cy + 0.5);
    };
    const xAt = (i) => { const x = ts.logicalToCoordinate(i); return x == null || x < -10 || x > size.width + 10 ? null : x; };
    this.fillSpots = [];
    for (const bo of state.breakouts || []) { const x = xAt(bo.i); if (x != null) glyph(x, '\u25b2', TH.surface, TH.faint, TH.muted); }
    if (settings.bookLines && state.book && state.fillsAt) {
      const sym = (g) => (g.some((f) => f.act === 'buy') ? 'B' : g.some((f) => f.act === 'sell') ? 'S' : g[0].side === 'buy' ? '+' : 'T');
      for (const [i, fs] of state.fillsAt) {
        const x = xAt(i);
        if (x == null) continue;
        const buys = fs.filter((f) => f.side === 'buy');
        const sells = fs.filter((f) => f.side !== 'buy');
        const both = buys.length && sells.length;
        if (buys.length) { glyph(both ? x - 6 : x, sym(buys), TH.own, null, TH.onOwn); this.fillSpots.push({ x: both ? x - 6 : x, y: cy, i, side: 'buy' }); }
        if (sells.length) { glyph(both ? x + 6 : x, sym(sells), TH.surface, TH.own, TH.own); this.fillSpots.push({ x: both ? x + 6 : x, y: cy, i, side: 'sell' }); }
      }
    }
    ctx.restore();
  },
  draw(ctx, size) {
    this.spots = [];
    if (!state.bars.length || !drawings) return;
    const tf = TIMEFRAMES[state.tf];
    const xOf = (date) => {
      const t = Date.parse(date + (tf.intraday ? 'T17:00:00Z' : 'T00:00:00Z')) / 1000;
      const l = drawings.timeToLogical(t);
      return l == null ? null : drawings.lx(l);
    };
    const items = [];
    for (const r of state.results.get(state.code) || []) {
      const s = r.eps.surprise;
      items.push({ date: r.date, color: s > 0 ? TH.up : s < 0 ? TH.down : TH.faint, report: r });
    }
    const e = state.earnings.get(state.code);
    if (e && !items.some((x) => x.date === e.date)) items.push({ date: e.date, color: TH.amber, upcoming: e, dashed: true });
    if (studio()) { this.drawRail(ctx, size); this.drawNews(ctx, size); } else { this.newsSpots = []; this.fillSpots = []; }
    ctx.save();
    for (const it of items) {
      const x = xOf(it.date);
      if (x == null || x < 0 || x > size.width) continue;
      const h = 18;
      const y = size.height - h - 3;
      if (it.dashed) {
        ctx.strokeStyle = withAlpha(TH.amber, 0.6);
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, 0);
        ctx.lineTo(Math.round(x) + 0.5, y - 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.fillStyle = it.color;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x - 9, y, 18, h, 5); else ctx.rect(x - 9, y, 18, h);
      ctx.fill();
      ctx.fillStyle = it.color === TH.faint ? TH.surface : TH.onAccent;
      ctx.font = `600 11px ${TH.fontNum}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('E', x, y + h / 2);
      this.spots.push({ x, y, item: it });
    }
    ctx.restore();
  },
};

// ---------------------------------------------------------------- past earnings
/** The last 8 reports from SEC EDGAR, with Finnhub's EPS estimates (last 4 quarters) and revenue estimate (latest). */
let resultsTimer = null;
/** Past reports for the open stock, once it has been open half a second (stepping through a list costs nothing). */
function loadResults(code) {
  clearTimeout(resultsTimer);
  resultsTimer = setTimeout(async () => {
    await fetchResults(code);
    // the stocks either side in the list, ahead of time, so paging shows their markers at once
    const codes = sortedCodes();
    const i = codes.indexOf(code);
    if (i < 0 || code !== state.code) return;
    for (const c of [codes[i + 1], codes[i - 1]]) if (c && code === state.code) await fetchResults(c, true);
  }, 250);
}
async function fetchResults(code, ahead = false) {
  const prov = state.provider;
  if (prov?.kind !== 'eodhd' || !code.endsWith('.US') || state.results.has(code) || (!ahead && code !== state.code)) return;
  const kept = store.get('results.' + code, null); // kept in this browser for 12 hours
  if (kept && kept.fund && kept.v === 4 && Date.now() - kept.at < 3 * 3600e3) {
    state.results.set(code, kept.reports);
    fundOf.set(code, kept.fund);
    if (kept.shares) sharesOf.set(code, kept.shares);
    if (code === state.code) renderDetails();
    earningsMarks.requestUpdate?.();
    return;
  }
  state.results.set(code, []);
  const symbol = ticker(code);
  // the SEC's figures (the relay, no Finnhub limit) draw the markers as soon as they come; the estimates follow
  const secP = prov.get('/results', { symbol }).catch(() => null);
  const epsP = prov.finnhub('/eps', { symbol }).catch(() => null);
  // the bulk calendar already holds the last 45 days' dates, with their revenue estimates
  const today = state.earnings.get(code);
  const calendar = [...(state.earningsPast.get(code) || []), ...(today ? [today] : [])]; // with today's, once it's out
  const sec = await secP;
  if (sec) {
    state.results.set(code, pastReports(sec, { eps4: [], calendar }));
    earningsMarks.requestUpdate?.();
  }
  const eps4 = await epsP;
  const reports = sec ? pastReports(sec, { eps4: Array.isArray(eps4) ? eps4 : [], calendar }) : [];
  state.results.set(code, reports);
  const fund = sec ? growth(sec) : [];
  fundOf.set(code, fund);
  const shares = sec ? sharesOut(sec) : null;
  if (shares) sharesOf.set(code, shares);
  if (sec && eps4) store.set('results.' + code, { at: Date.now(), reports, fund, shares, v: 4 });
  earningsMarks.requestUpdate?.();
  if (code === state.code) renderDetails();
}
const fundOf = new Map(); // code -> quarterly EPS and sales growth (SEC filings)
const sharesOf = new Map(); // code -> { n, end, form, basic }: shares outstanding from the latest filing
/** The shares outstanding from the SEC answer: the cover page's count, or the latest quarter's average basic shares. */
function sharesOut(sec) {
  const pick = (concept, quarterOnly) => {
    const u = (concept?.units?.shares || []).filter((x) => x.val > 0 && x.end
      && (!quarterOnly || !x.start || (Date.parse(x.end) - Date.parse(x.start)) / 864e5 < 100));
    u.sort((a, b) => b.end.localeCompare(a.end) || String(b.filed).localeCompare(String(a.filed)));
    return u[0] || null;
  };
  // every class from the latest filing's cover page, when the relay could read it
  const cover = pick(sec.shares, false);
  const basic = pick(sec.sharesBasic, true);
  // (unless it's far from the quarter's average shares: a page read wrong)
  const near = (v) => !basic || (v > basic.val * 0.7 && v < basic.val * 1.4);
  if (sec.cover?.n > 0 && near(sec.cover.n)) return { n: sec.cover.n, end: sec.cover.date, form: sec.cover.form || '', basic: false, classes: true };
  // the cover page's count, unless it's far older than the quarters (it stopped being filed)
  const useCover = cover && (!basic || Date.parse(cover.end) > Date.parse(basic.end) - 300 * 864e5);
  const x = useCover ? cover : basic;
  // a count over 15 months old is another company's (GOOG's symbol finds the old Google Inc. at the SEC): none
  if (x && Date.now() - Date.parse(x.end) > 456 * 864e5) return null;
  return x ? { n: x.val, end: x.end, form: x.form || '', basic: !useCover } : null;
}
/** Market cap for the listing line: "Market cap $1.45T mega", from the filed shares and the price now. */
function capHtml(code, price) {
  const s = sharesOf.get(code);
  if (!s || !Number.isFinite(price) || price <= 0 || Date.now() - Date.parse(s.end) > 456 * 864e5) return '';
  const cap = s.n * price;
  const size = cap >= 200e9 ? 'mega' : cap >= 10e9 ? 'large' : cap >= 2e9 ? 'mid' : cap >= 300e6 ? 'small' : 'micro';
  const why = `${fmtBig(s.n)} shares ${s.basic ? '(average basic shares, quarter to ' : s.classes ? '(every class, the cover of the ' : '(as of '}${s.classes ? `${s.form} filed ${fmtDay(s.end)}` : `${fmtDay(s.end)}${s.form ? `, ${s.form}` : ''}`}) \u00d7 the price`;
  return ` \u00b7 <span class="dt-cap" title="${esc(why)}">Market cap <b>` + '$' + `${fmtBig(cap)}</b> <small>${size}</small></span>`;
}
/** EPS and sales by quarter with growth against a year before, newest first; ▲ where growth sped up. */
function fundHtml(code) {
  const rows = fundOf.get(code);
  if (!rows?.length || !rows.some((r) => r.eps.val != null || r.rev.val != null)) return '';
  const q = (end) => { const d = new Date(end + 'T12:00:00Z'); return `${d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} \u2019${String(d.getUTCFullYear()).slice(2)}`; };
  const pctCell = (x, older) => {
    if (x.pct == null) return x.val != null && x.prev != null && x.prev <= 0 && x.val > 0 ? '<td class="up" title="A profit after a loss a year before">turned +</td>' : '<td class="muted">\u2014</td>';
    const faster = older?.pct != null && x.pct > older.pct;
    return `<td class="${dirClass(x.pct)}"${faster ? ' title="Growth sped up from the quarter before"' : ''}>${x.pct >= 0 ? '+' : '\u2212'}${Math.abs(x.pct).toFixed(0)}%${faster ? ' \u25B2' : ''}</td>`;
  };
  const money = (v) => (v == null ? '\u2014' : fmtBig(v));
  const shown = rows.slice(0, 5);
  // the last three quarters each faster than the one before: accelerating
  const accel = (k) => rows.length >= 4 && [0, 1, 2].every((i) => rows[i][k].pct != null && rows[i + 1][k].pct != null && rows[i][k].pct > rows[i + 1][k].pct);
  const tags = [accel('eps') ? 'EPS accelerating' : '', accel('rev') ? 'Sales accelerating' : ''].filter(Boolean);
  return `<div class="dt-block"><div class="dt-lbl">Earnings and sales growth <span class="lbl-note">\u00b7 vs a year before</span></div>
    ${tags.length ? `<div class="fund-tags">${tags.map((t) => `<span>${t}</span>`).join('')}</div>` : ''}
    <table class="fund"><thead><tr><th>Quarter</th><th>EPS</th><th></th><th>Sales</th><th></th></tr></thead><tbody>
    ${shown.map((r, i) => `<tr><td>${q(r.end)}</td><td title="${r.eps.derived ? 'Fourth quarter: the year less its first three' : 'Diluted EPS (GAAP)'}">${r.eps.val == null ? '\u2014' : r.eps.val.toFixed(2)}</td>${pctCell(r.eps, rows[i + 1]?.eps)}<td>${money(r.rev.val)}</td>${pctCell(r.rev, rows[i + 1]?.rev)}</tr>`).join('')}
    </tbody></table><p class="bk-note">From the company's 10-Q and 10-K filings (GAAP).</p></div>`;
}
const fmtBig = (v) => {
  if (!Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  const s = a >= 1e12 ? (a / 1e12).toFixed(2) + 'T' : a >= 1e9 ? (a / 1e9).toFixed(2) + 'B' : a >= 1e6 ? (a / 1e6).toFixed(2) + 'M' : a.toFixed(0);
  return (v < 0 ? MINUS : '') + s;
};
const fmtDay = (d) => {
  const t = new Date(d + 'T12:00:00Z');
  return `${t.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })} ${t.getUTCDate()} ${t.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })} ’${String(t.getUTCFullYear()).slice(2)}`;
};
const fmtMonth = (d) => {
  const t = new Date(d + 'T12:00:00Z');
  return `${t.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })} ’${String(t.getUTCFullYear()).slice(2)}`;
};
const timingIcon = (h) => (h === 'amc' ? `<span class="et-when" title="After the close">${icon('moon', 14)}</span>`
  : h === 'bmo' ? `<span class="et-when" title="Before the open">${icon('sun', 14)}</span>` : '');
function earnCardHtml(it) {
  const row = (k, v, cls = '', title = '') => `<div class="et-row"${title ? ` title="${esc(title)}"` : ''}><span>${k}</span><b class="${cls}">${v}</b></div>`;
  const num = (v, d = 2) => (Number.isFinite(v) ? (v < 0 ? MINUS : '') + Math.abs(v).toFixed(d) : '—');
  if (it.upcoming) {
    const u = it.upcoming;
    return `<div class="et-h"><span class="et-ic up">E</span><b>Next earnings</b></div>
      ${row('Date', `${fmtDay(u.date)} ${timingIcon(u.hour)}`)}
      ${u.quarter ? row('Quarter', `Q${u.quarter} ${u.year}`) : ''}
      <div class="et-sec">Estimates</div>
      ${row('EPS', num(u.epsEstimate, 3))}
      ${row('Revenue', fmtBig(u.revenueEstimate))}`;
  }
  const r = it.report;
  const sCls = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '');
  const sTxt = (v, p, f) => (Number.isFinite(v) ? `${v > 0 ? '+' : ''}${f(v)}${Number.isFinite(p) ? ` (${p > 0 ? '+' : p < 0 ? MINUS : ''}${Math.abs(p).toFixed(2)}%)` : ''}` : '—');
  const est = Number.isFinite(r.eps.estimate);
  return `<div class="et-h"><span class="et-ic ${sCls(r.eps.surprise)}">E</span><b>Earnings &amp; revenue</b></div>
    ${row('Date', `${fmtDay(r.date)} ${timingIcon(r.timing)}`)}
    ${row('Period ending', fmtMonth(r.periodEnd))}
    <div class="et-sec">Earnings per share</div>
    ${row('Reported', num(r.eps.std), '', 'Adjusted EPS (Finnhub), which leaves out one-off items: what the estimates forecast, as TradingView shows it')}
    ${row('GAAP', num(r.eps.gaap) + (r.eps.gaapDerived ? '*' : ''), '', 'Diluted EPS from the company\'s SEC filings')}
    ${row('Estimate', num(r.eps.estimate, 3))}
    ${row('Surprise', sTxt(r.eps.surprise, r.eps.surprisePct, (v) => num(v, 3)), sCls(r.eps.surprise), Number.isFinite(r.eps.std) ? 'Reported (adjusted) EPS against the estimate' : 'GAAP EPS against the estimate (no adjusted figure)')}
    <div class="et-sec">Revenue</div>
    ${row('Reported', fmtBig(r.revenue.reported) + (r.revenue.derived ? '*' : ''))}
    ${row('Estimate', fmtBig(r.revenue.estimate))}
    ${row('Surprise', sTxt(r.revenue.surprise, r.revenue.surprisePct, fmtBig), sCls(r.revenue.surprise))}
    ${r.eps.gaapDerived || r.revenue.derived ? '<p class="et-note">* Fourth fiscal quarter: the annual report less the first three quarters.</p>' : ''}
    ${!est ? '<p class="et-note">Estimates: Finnhub\'s free plan covers the last 4 quarters (revenue, the latest only).</p>' : ''}`;
}
/** The earnings card when the pointer is on an E marker; true if shown. */
function renderEarnTip(param) {
  const tip = $('#fillTip');
  if (!param?.point || !earningsMarks.spots.length) return false;
  const spot = earningsMarks.spots.find((s) => Math.abs(param.point.x - s.x) <= 10 && param.point.y >= s.y - 4 && param.point.y <= s.y + 22);
  if (!spot) { if (tip.dataset.kind === 'earn') { tip.hidden = true; tip.dataset.kind = ''; } return false; }
  tip.innerHTML = earnCardHtml(spot.item);
  tip.dataset.kind = 'earn';
  tip.hidden = false;
  const wrap = $('.chart-wrap');
  let left = spot.x + 14;
  if (left + tip.offsetWidth > wrap.clientWidth - 72) left = spot.x - tip.offsetWidth - 14;
  tip.style.left = `${Math.max(8, left)}px`;
  tip.style.top = `${Math.max(8, spot.y - tip.offsetHeight - 8)}px`;
  return true;
}


// ---------------------------------------------------------------- company news (Alpaca, through the relay)
const newsCache = new Map(); // "days|symbols" -> { at, items }
const alpacaSym = (code) => ticker(code).replace(/-/g, '.');
/** Stories for these stocks over the last `days` days, newest first (one call; the relay keeps it 5 minutes). */
async function fetchNews(codes, days) {
  const prov = state.provider;
  if (prov?.kind !== 'eodhd') return [];
  const syms = [...new Set(codes.filter((c) => c.endsWith('.US')).flatMap((c) => [alpacaSym(c), ...(SIBLINGS[alpacaSym(c)] || [])]))].slice(0, 100);
  if (!syms.length) return [];
  const key = days + '|' + [...syms].sort().join(',');
  const hit = newsCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60e3) return hit.items;
  const items = await prov.get('/news', { symbols: syms.join(','), days, _why: 'news' });
  newsCache.set(key, { at: Date.now(), items: Array.isArray(items) ? items : [] });
  return newsCache.get(key).items;
}
/** The stories that matter for these stocks: a row per stock a story is about, typed, near-copies dropped, newest first. */
function relevantNews(items, codes) {
  const bySym = new Map();
  for (const c of codes) for (const s of [alpacaSym(c), ...(SIBLINGS[alpacaSym(c)] || [])]) if (!bySym.has(s)) bySym.set(s, c);
  const out = [];
  for (const it of items) {
    const seen = new Set();
    for (const s of it.sy || []) {
      const code = bySym.get(s);
      if (!code || seen.has(code)) continue; // GOOG and GOOGL on one story: once
      seen.add(code);
      const c = classify({ headline: it.h, symbols: (it.sy || []).filter((x) => bySym.get(x) !== code || x === s) }, alpacaSym(code), metaOf(code).name || '');
      if (!c) continue;
      out.push({ ...it, code, sym: s, kind: c.kind, label: c.label, rank: c.rank, headline: it.h, created_at: new Date(it.t * 1000).toISOString() });
    }
  }
  out.sort((a, b) => b.t - a.t);
  return dropSuperseded(dedupe(out));
}
const newsDaily = new Map(); // code -> daily rows already loaded (the lists' 20-day charts load them): for each story's move
async function loadNewsDaily(codes) {
  const cache = state.provider?.cache;
  if (!cache) return;
  for (const c of codes) {
    const hit = cache.get(c + '|d') || cache.get(c + '|dfull');
    if (hit) { const rows = await hit.p.catch(() => null); if (rows?.length) newsDaily.set(c, rows); }
  }
}
/** The session a story fell in: its day, or the next one when it came after the 4 pm ET close. */
function storySession(t) {
  const day = etDay(t);
  const mins = ((t + tzOffset(t, 'America/New_York')) - day) / 60;
  return { day, after: mins >= 960 };
}
/** The stock's move (%) in the session the story fell in, from its daily history; NaN when it isn't loaded. */
function storyMove(code, t) {
  const rows = (code === state.code && state.curDaily) || newsDaily.get(code);
  if (!rows?.length) return NaN;
  const { day, after } = storySession(t);
  const i = rows.findIndex((r) => (after ? r.time > day : r.time >= day));
  if (i < 1) return NaN;
  const q = state.quotes.get(code);
  const close = i === rows.length - 1 && Number.isFinite(q?.price) ? q.price : rows[i].close;
  return (close / rows[i - 1].close - 1) * 100;
}
/** The move to show beside a story: its session's, or, before that session trades, the pre-market or after-hours move. */
function storyMoveInfo(code, t) {
  const v = storyMove(code, t);
  if (Number.isFinite(v)) return { pct: v, tag: '' };
  const rows = (code === state.code && state.curDaily) || newsDaily.get(code);
  const e = extShown(code);
  if (!rows?.length || !e || !Number.isFinite(e.pct)) return { pct: NaN, tag: '' };
  const { day, after } = storySession(t);
  const last = rows[rows.length - 1].time;
  // the story came after the latest session's close, or before today's open: the extended-hours move is its reaction
  if ((after && day >= last) || (!after && day > last)) return { pct: e.pct, tag: e.kind === 'pre' ? 'pre' : e.kind === 'night' ? 'overnight' : 'after hours' };
  return { pct: NaN, tag: '' };
}
/** Important: an event that changes the story, or any story on a day the stock moved 4% or more. */
const importantNews = (x) => x.rank >= 3 || Math.abs(storyMove(x.code, x.t)) >= 4;
const newsTag = (x) => (x.label && x.rank >= 2 ? `<span class="nz-tag k${Math.min(5, Math.max(3, x.rank))}">${esc(x.label)}</span>` : '');
const newsTime = (t) => new Intl.DateTimeFormat('en-US', { timeZone: tzName(), hour: 'numeric', minute: '2-digit' }).format(new Date(t * 1000)).toLowerCase().replace(' ', ' ');
function newsDayLabel(t) {
  const f = (d) => new Intl.DateTimeFormat('en-US', { timeZone: tzName(), weekday: 'short', month: 'short', day: 'numeric' }).format(d);
  const day = f(new Date(t * 1000));
  if (day === f(new Date())) return `Today · ${day}`;
  if (day === f(new Date(Date.now() - 86400e3))) return `Yesterday · ${day}`;
  return day;
}
const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : '');
/** The chart bar a story belongs to (the session it fell in), or -1. */
function newsBar(t) {
  const bars = state.bars;
  if (!bars.length || TIMEFRAMES[state.tf].intraday) return -1;
  const { day, after } = storySession(t);
  const target = after ? day + 86400 : day;
  let lo = 0;
  let hi = bars.length - 1;
  if (target < bars[0].time) return -1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (bars[m].time <= target) lo = m; else hi = m - 1; }
  return lo;
}

const stockNews = new Map(); // code -> { at, list }
/** The open stock's news (60 days), for Details and the chart's N markers. */
async function loadStockNews(code) {
  if (!code?.endsWith('.US') || state.provider?.kind !== 'eodhd') return;
  const cur = stockNews.get(code);
  if (cur && Date.now() - cur.at < 5 * 60e3) return;
  stockNews.set(code, { at: Date.now(), list: cur?.list || null });
  try {
    const items = await fetchNews([code], 60);
    stockNews.set(code, { at: Date.now(), list: relevantNews(items, [code]) });
  } catch {
    stockNews.set(code, { at: 0, list: cur?.list || null }); // no news (no keys, or Alpaca down): no block, not "none"
    return;
  }
  if (code === state.code) { renderDetails(); earningsMarks.requestUpdate?.(); }
}
/** Details: the stock's latest stories that matter, by day; the chart marker's day highlighted. */
function newsHtml(code) {
  if (!studio() || !code?.endsWith('.US') || state.provider?.kind !== 'eodhd') return '';
  const s = stockNews.get(code);
  if (!s?.list) return '';
  if (!s.list.length) return '<div class="dt-block nz-blk"><div class="dt-lbl">News</div><p class="nz-none">No company news in the last 60 days.</p></div>';
  const hlBar = state.newsBar ?? -1;
  const lit = (x) => hlBar >= 0 && newsBar(x.t) === hlBar;
  let shown = s.list.filter((x) => x.rank >= 2 || importantNews(x)).slice(0, 5);
  const extra = s.list.filter((x) => lit(x) && !shown.includes(x));
  shown = [...shown, ...extra].sort((a, b) => b.t - a.t);
  const more = s.list.length - shown.length;
  let h = `<div class="dt-block nz-blk" id="nzBlock"><div class="dt-lbl">News<button class="nz-all" data-news-stock>All</button></div>`;
  for (const x of shown) {
    // the day goes in the meta line, not a header per day: the panel is narrow
    const d = newsDayLabel(x.t).replace(/ · .*/, '').replace(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), /, '');
    const u = safeUrl(x.u);
    h += `<a class="nz-it${lit(x) ? ' hl' : ''}"${u ? ` href="${esc(u)}" target="_blank" rel="noopener"` : ''}><b>${newsTag(x)}${esc(x.h)}</b><small>${esc(d)}, ${newsTime(x.t)} · ${esc(x.src || 'News')}</small></a>`;
  }
  if (more > 0) h += `<button class="nz-more" data-news-stock>${more} more in the last 60 days</button>`;
  return h + '</div>';
}
/** A tap on a chart N marker: that session's stories, highlighted in Details (the phone: the news view, at that day). */
function openNewsDay(i) {
  state.newsBar = i;
  earningsMarks.requestUpdate?.();
  if (isPhone()) { openNewsFeed({ code: state.code, bar: i }); return; }
  toggleDetails(true);
  renderDetails();
  requestAnimationFrame(() => $('#details .nz-it.hl')?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
}

// the news view: your holdings and the open list, or one stock
const nf = { mode: 'important', kind: 'all', code: null, bar: -1, list: null, open: new Set(), at: 0 };
const NEWS_KINDS = [['all', 'Everything', null], ['results', 'Results', ['results', 'guidance']], ['deal', 'Deals', ['deal']], ['rating', 'Ratings', ['rating', 'target']], ['leader', 'Leadership', ['leader']], ['legal', 'Legal & risk', ['legal']], ['restruct', 'Restructuring', ['restruct']]];
const feedCodes = () => [...new Set([...holdingCodes(), ...(isBig() ? [] : activeList().codes)])].filter((c) => c.endsWith('.US')).slice(0, 100);
let feedNews = null; // the holdings-and-list stories, for Today's line
async function loadFeed({ quiet = false } = {}) {
  const codes = nf.code ? [nf.code] : feedCodes();
  if (!codes.length) { nf.list = []; return; }
  try {
    const items = await fetchNews(codes, nf.code ? 60 : 7);
    await loadNewsDaily(codes);
    nf.list = relevantNews(items, codes);
    if (!nf.code) feedNews = nf.list;
  } catch (err) {
    if (!quiet) nf.list = nf.list || [];
    nf.err = err.message;
  }
}
async function openNewsFeed({ code = null, bar = -1 } = {}) {
  nf.code = code;
  nf.bar = bar;
  nf.open = new Set();
  nf.list = null;
  if (code) nf.mode = 'all';
  const d = $('#newsDlg');
  if (!d.open) d.showModal();
  renderNewsFeed();
  await loadFeed();
  renderNewsFeed();
  if (bar >= 0) requestAnimationFrame(() => $('#newsBody .nz-row.hl')?.scrollIntoView({ block: 'start' }));
}
function renderNewsFeed() {
  const codes = nf.code ? [nf.code] : feedCodes();
  $('#newsTitle').textContent = nf.code ? `${ticker(nf.code)} news` : 'News';
  $('#newsSub').textContent = nf.code ? 'the last 60 days' : `${codes.length} stocks · your holdings${isBig() ? '' : ` and ${activeList().name}`} · 7 days`;
  $('#newsCtl').innerHTML = `<div class="nz-seg" role="group" aria-label="Which stories">${[['important', 'Important'], ['all', 'All']].map(([k, l]) => `<button data-nm="${k}" aria-pressed="${nf.mode === k}">${l}</button>`).join('')}</div>`
    + `<div class="nz-chips">${NEWS_KINDS.map(([k, l]) => `<button class="nz-chip" data-nk="${k}" aria-pressed="${nf.kind === k}">${esc(l)}</button>`).join('')}</div>`;
  const body = $('#newsBody');
  if (!nf.list) { body.innerHTML = '<p class="nz-none">Loading the news…</p>'; return; }
  const kinds = NEWS_KINDS.find(([k]) => k === nf.kind)?.[2];
  const pool = nf.list.filter((x) => !kinds || kinds.includes(x.kind));
  const shown = pool.filter((x) => nf.mode === 'all' || importantNews(x) || (nf.bar >= 0 && newsBar(x.t) === nf.bar));
  if (!shown.length) { body.innerHTML = `<p class="nz-none">${nf.err ? esc(nf.err) : nf.mode === 'important' && pool.length ? 'Nothing important. <button class="nz-link" data-nm="all">Show all stories</button>' : 'No stories.'}</p>`; return; }
  let h = '';
  let day = '';
  for (const x of shown) {
    const d = newsDayLabel(x.t);
    if (d !== day) { h += `<div class="nz-dh">${esc(d)}</div>`; day = d; }
    const mi = storyMoveInfo(x.code, x.t);
    const key = x.id + '|' + x.code;
    const open = nf.open.has(key);
    const u = safeUrl(x.u);
    h += `<div class="nz-row${open ? ' open' : ''}${nf.bar >= 0 && newsBar(x.t) === nf.bar ? ' hl' : ''}" data-nid="${esc(key)}">
      <div class="nz-sym"><b>${esc(ticker(x.code))}</b>${Number.isFinite(mi.pct) ? `<span class="${dirClass(mi.pct)}">${fmtPct(mi.pct)}</span>${mi.tag ? `<small>${mi.tag}</small>` : ''}` : ''}</div>
      <div class="nz-txt"><div class="h">${newsTag(x)}${esc(x.h)}</div>${x.s ? `<div class="s">${esc(x.s)}</div>` : ''}<div class="m">${esc(x.src || 'News')} · ${newsTime(x.t)}</div>
      ${open ? `<div class="nz-acts">${u ? `<a href="${esc(u)}" target="_blank" rel="noopener">Read the article ↗</a>` : ''}<button data-nchart="${esc(x.code)}">Chart</button></div>` : ''}</div></div>`;
  }
  if (nf.mode === 'important') {
    const bg = pool.filter((x) => !shown.includes(x));
    if (bg.length) {
      const by = {};
      for (const x of bg) { const k = x.kind === 'target' ? 'price-target changes' : x.kind === 'product' ? 'product news' : x.kind === 'insider' ? 'insider trades' : 'other stories'; by[k] = (by[k] || 0) + 1; }
      h += `<button class="nz-group" data-nm="all"><b>${bg.length} more</b> in All: ${Object.entries(by).map(([k, n]) => `${k} (${n})`).join(', ')}</button>`;
    }
  }
  body.innerHTML = h;
}
function bindNews() {
  $('#newsBtn').addEventListener('click', () => openNewsFeed());
  $('#newsClose').addEventListener('click', () => $('#newsDlg').close());
  // the phone: drag the sheet's top down to close it
  {
    const dlg = $('#newsDlg');
    let y0 = null;
    let dy = 0;
    $('#newsDlg .nz-top').addEventListener('pointerdown', (e) => {
      if (!isPhone() || e.target.closest('button, a')) return;
      y0 = e.clientY; dy = 0;
      dlg.classList.add('dragging'); dlg.classList.remove('settle');
      e.currentTarget.setPointerCapture(e.pointerId);
    });
    $('#newsDlg .nz-top').addEventListener('pointermove', (e) => {
      if (y0 == null) return;
      dy = Math.max(0, e.clientY - y0);
      dlg.style.transform = `translateY(${dy}px)`;
    });
    const end = () => {
      if (y0 == null) return;
      y0 = null;
      dlg.classList.remove('dragging'); dlg.classList.add('settle');
      if (dy > 90) { dlg.style.transform = 'translateY(100%)'; setTimeout(() => { dlg.close(); dlg.style.transform = ''; dlg.classList.remove('settle'); }, 220); }
      else dlg.style.transform = '';
    };
    $('#newsDlg .nz-top').addEventListener('pointerup', end);
    $('#newsDlg .nz-top').addEventListener('pointercancel', end);
  }
  $('#newsDlg').addEventListener('close', () => { if (nf.bar >= 0) { nf.bar = -1; } });
  $('#newsDlg').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) { e.currentTarget.close(); return; }
    const m = e.target.closest('[data-nm]');
    if (m) { nf.mode = m.dataset.nm; renderNewsFeed(); return; }
    const k = e.target.closest('[data-nk]');
    if (k) { nf.kind = k.dataset.nk; renderNewsFeed(); return; }
    const c = e.target.closest('[data-nchart]');
    if (c) { $('#newsDlg').close(); selectSymbol(c.dataset.nchart); document.dispatchEvent(new CustomEvent('chartdesk:open')); return; }
    if (e.target.closest('a')) return; // the article opens in a new tab
    const row = e.target.closest('[data-nid]');
    if (row) { const id = row.dataset.nid; if (nf.open.has(id)) nf.open.delete(id); else nf.open.add(id); renderNewsFeed(); }
  });
  $('#details').addEventListener('click', (e) => { if (e.target.closest('[data-news-stock]')) openNewsFeed({ code: state.code }); });
  chart.subscribeClick((p) => {
    if (!p?.point) return;
    const s = earningsMarks.newsSpots.find((x) => Math.abs(p.point.x - x.x) <= 11 && Math.abs(p.point.y - x.y) <= 11);
    if (s) openNewsDay(s.i);
  });
  // the holdings-and-list stories every 10 minutes while the page is on screen, for Today's line
  const tick = async () => {
    if (state.provider?.kind !== 'eodhd' || !studio()) return;
    if (away()) { missed.add(tick); return; }
    const was = nf.code;
    if (was || $('#newsDlg').open) return;
    await loadFeed({ quiet: true });
    if (todayOpen()) renderToday();
  };
  setInterval(tick, 10 * 60e3);
  setTimeout(tick, 8000);
}
/** Today's line: how many important stories on your stocks in the last day. */
function newsLine() {
  if (!feedNews || !studio()) return '';
  const n = feedNews.filter((x) => Date.now() / 1000 - x.t < 86400 && importantNews(x)).length;
  return n ? `<button class="br-news" data-news><span class="t"><b>${n}</b> important ${n === 1 ? 'story' : 'stories'} on your stocks in the last day</span><span class="go">›</span></button>` : '';
}


// ---------------------------------------------------------------- quick search (the phone)
/**
 * The round search button beside the tab bar opens a sheet: the field at the bottom (over the keyboard), your recent
 * searches and recently viewed stocks above it before you type, matches as you type. Every price in it is fetched
 * fresh when it opens and every 10 seconds while it's open: IEX's real-time trade in the session, the pre-market or
 * after-hours price outside it (IEX from 8:00 to 5:00 pm ET, EODHD's quote otherwise), live trades where they stream.
 */
const qs = { q: '', local: [], remote: [], asked: new Map(), poll: null, remoteTimer: null, priceTimer: null, seq: 0 };
const searchesKey = () => 'searches.' + (state.provider?.kind || 'eodhd');
const qsOpen = () => !$('#qsSheet').hidden;
/** The stocks the phone already knows (lists, holdings, recents, the S&P 500 and 400), with their names. */
function qsPool() {
  const pool = new Map();
  const add = (code, name) => { if (code && !pool.has(code)) pool.set(code, name || metaOf(code).name || ''); };
  for (const c of store.get('recent.' + (state.provider?.kind || 'eodhd'), [])) add(c);
  for (const c of store.get(searchesKey(), [])) add(c);
  for (const c of holdingCodes()) add(c);
  for (const c of BOND_CODES) add(c);
  for (const l of state.lists?.lists || []) for (const c of l.codes || []) add(c);
  for (const w of ['sp500', 'sp400']) for (const [t, v] of Object.entries(store.get('index.' + w, null)?.members || {})) add(`${t}.US`, Array.isArray(v) ? v[0] : v?.name || v);
  return pool;
}
/** Matches from what the phone knows: the exact ticker first, then tickers starting so, then names. */
function qsLocal(text) {
  const q = text.trim().toUpperCase();
  if (!q) return [];
  const out = [];
  for (const [code, name] of qsPool()) {
    const t = ticker(code).toUpperCase();
    const n = String(name || '').toUpperCase();
    const score = t === q ? 0 : t.startsWith(q) ? 1 : n.split(/[\s,.()&-]+/).some((w) => w.startsWith(q)) ? 2 : n.includes(q) ? 3 : 9;
    if (score < 9) out.push({ code, name, score });
  }
  return out.sort((a, b) => a.score - b.score || ticker(a.code).length - ticker(b.code).length || ticker(a.code).localeCompare(ticker(b.code))).slice(0, 12);
}
/** EODHD's matches, the likeliest first: the exact ticker, US listings, common stock and ETFs; then the rest. */
function qsRank(hits, text) {
  const q = text.trim().toUpperCase();
  const score = (h) => {
    const t = h.code.split('.')[0].toUpperCase();
    const kind = /common stock|etf|fund/i.test(h.type || '') ? 0 : 1;
    const odd = /\b(PRF|PFD|PREF|PERPETUAL|NOTES?|BOND|WARRANTS?)\b/i.test(h.name || '') ? 1 : 0;
    return (t === q ? 0 : t.startsWith(q) ? 1 : 2) + (h.exchange === 'US' ? 0 : 4) + kind * 2 + odd * 8;
  };
  return hits.filter((h) => h.code && !/\.(INDX|MONEY|BOND)$/.test(h.code)).map((h, i) => ({ h, s: score(h), i })).sort((a, b) => a.s - b.s || a.i - b.i).map((x) => x.h);
}
function qsShown() {
  if (qs.q) return [...qs.local.map((x) => x.code), ...qs.remote.map((x) => x.code)].filter((c, i, a) => a.indexOf(c) === i).slice(0, 15);
  return [...new Set([...store.get(searchesKey(), []).slice(0, 8), ...store.get('recent.' + (state.provider?.kind || 'eodhd'), []).slice(0, 12)])];
}
/** Fresh prices for what the sheet shows: real time where the hour allows it. */
async function qsPrices(codes) {
  const prov = state.provider;
  if (!prov || prov.kind !== 'eodhd' || !codes.length) return;
  const s = extSession();
  // a delayed quote first for what has none, or (not streaming, outside the session's real-time feed) an old one
  const need = codes.filter((c) => {
    const q = state.quotes.get(c);
    if (!q) return true;
    if (isLive(c)) return false;
    const usSession = c.endsWith('.US') && s === 'regular' && !prov.noSnap;
    return !usSession && (!q.at || Date.now() - q.at > 60e3) && needsQuote(c, q);
  }).slice(0, 20);
  if (need.length) {
    try { for (const q of await prov.quotes(need, 'search')) if (!isLive(q.code)) state.quotes.set(q.code, q); } catch { /* the next refresh */ }
  }
  if (prov !== state.provider) return;
  if (s === 'regular') await applySnap(codes);
  else if (EXT_SESSIONS.includes(s)) {
    await snapExt(codes, s);
    // outside IEX's hours (and for what IEX hasn't traded): the relay's extended-hours quote, if not fetched lately
    const today = s === 'night' ? nightOf() : etParts(Date.now()).date;
    const stale = codes.filter((c) => c.endsWith('.US') && !isLive(c)).map(tickerOf).filter((t) => {
      const e = ext.get(t);
      const fresh = e && e.kind === s && e.date === today && Date.now() - e.time < 60e3;
      return !fresh && Date.now() - (qs.asked.get(t) || 0) > 60e3;
    }).slice(0, 50);
    if (stale.length) {
      try {
        const r = await prov.get('/ext', { s: stale.join(','), _why: 'ext' });
        for (const t of stale) qs.asked.set(t, Date.now());
        for (const [k, q] of Object.entries(r)) extKeep(k, extEntry(k, q)); // a newer live/Alpaca one stays
      } catch { /* the next refresh */ }
    }
  }
  if (qsOpen()) qsRender();
}
function qsRow(code, name) {
  const q = state.quotes.get(code);
  const p = q ? precisionOf(code, q.price) : 2;
  const list = activeList();
  const inList = list.codes.includes(code);
  const s = extSession();
  let xp = '';
  if (EXT_SESSIONS.includes(s) && code.endsWith('.US')) {
    const e = extShown(code);
    xp = e ? `<span class="qs-x" title="${esc(`${EXT_NAME[e.kind]} ${fmtNum(e.price, precisionOf(code, e.price))}, ${extTime(e)}`)}">${extIcon(e.kind)}${fmtPct(e.pct)}</span>` : `<span class="qs-x none">${extIcon(s)}–</span>`;
  }
  const e = EXT_SESSIONS.includes(s) ? extShown(code) : null;
  return `<div class="qs-row" data-qs-code="${esc(code)}">${avatar(code)}<span class="qs-t"><b>${esc(ticker(code))}${code.endsWith('.US') ? '' : ` <span class="qs-ex">${esc(code.split('.').pop())}</span>`}</b><small>${esc([name, metaOf(code).name].find((n) => n && n !== ticker(code) && n !== code) || '')}</small></span>
    <span class="qs-p">${q ? `<b${e ? ` class="qs-xp"` : ''}>${fmtNum(e ? e.price : q.price, e ? precisionOf(code, e.price) : p)}</b>` : '<span class="sk sk-num"></span>'}<span class="qs-pill"><span class="${dirClass(q?.change)}">${q ? fmtPct(q.changeP) : '–'}</span>${xp}</span></span>
    ${list.readonly ? '<span></span>' : inList ? `<button class="qs-add in" data-qs-rm="${esc(code)}" title="In ${esc(list.name)}: tap to remove" aria-label="Remove ${esc(ticker(code))} from ${esc(list.name)}">${icon('check', 15)}</button>` : `<button class="qs-add" data-qs-add="${esc(code)}" aria-label="Add ${esc(ticker(code))} to ${esc(list.name)}">${icon('plus', 16)}</button>`}</div>`;
}
function qsRender() {
  const box = $('#qsList');
  let h = '';
  if (!qs.q) {
    const searches = store.get(searchesKey(), []).slice(0, 8);
    const viewed = store.get('recent.' + (state.provider?.kind || 'eodhd'), []).slice(0, 12);
    // the latest nearest the field (the sheet reads from the bottom up)
    if (viewed.length) h += `<div class="qs-h"><span>Recently viewed</span></div>${[...viewed].reverse().map((c) => qsRow(c)).join('')}`;
    if (searches.length) h += `<div class="qs-h"><span>Recent searches</span><button data-qs-clear>Clear</button></div><div class="qs-chips">${searches.map((c) => `<button class="qs-chip" data-qs-code="${esc(c)}">${icon('clock', 13)}${esc(ticker(c))}</button>`).join('')}</div>`;
    if (!h) h = '<p class="qs-none">Type a ticker or a company name.</p>';
  } else {
    const rows = [...qs.local, ...qs.remote.filter((r) => !qs.local.some((x) => x.code === r.code))].slice(0, 15);
    // the best match just above the field
    h = qs.searching ? '<p class="qs-more">Searching every listing…</p>' : '';
    if (rows.length) h += `<div class="qs-h"><span>Results</span></div>${[...rows].reverse().map((r) => qsRow(r.code, r.name)).join('')}`;
    else if (!rows.length) h += `<p class="qs-none">Nothing matches “${esc(qs.q)}”.</p>`;
  }
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const key = qs.q + '|' + qsShown().join();
  box.innerHTML = h;
  // new results: show the bottom (the best match); a price refresh leaves where you scrolled alone
  if (key !== qs.drawn || atEnd) box.scrollTop = box.scrollHeight;
  qs.drawn = key;
}
function qsShow() {
  const sh = $('#qsSheet');
  sh.hidden = false;
  qs.q = '';
  qs.local = [];
  qs.remote = [];
  $('#qsInput').value = '';
  qsRender();
  requestAnimationFrame(() => $('#qsInput').focus());
  qsPrices(qsShown());
  clearInterval(qs.poll);
  qs.poll = setInterval(() => { if (!away() && qsOpen()) qsPrices(qsShown()); }, 10e3);
}
function qsHide() {
  $('#qsSheet').hidden = true;
  $('#qsInput').blur();
  clearInterval(qs.poll);
  clearTimeout(qs.remoteTimer);
  clearTimeout(qs.priceTimer);
}
function qsPick(code, searched) {
  if (searched) store.set(searchesKey(), [code, ...store.get(searchesKey(), []).filter((c) => c !== code)].slice(0, 8));
  qsHide();
  if (!state.meta[code] && qs.remote.find((r) => r.code === code)) { const r = qs.remote.find((x) => x.code === code); state.meta[code] = r; store.set('meta', state.meta); }
  selectSymbol(code);
  document.dispatchEvent(new CustomEvent('chartdesk:open'));
}
function qsType(text) {
  qs.q = text.trim();
  qs.local = qsLocal(qs.q);
  qs.remote = [];
  const seq = ++qs.seq;
  clearTimeout(qs.remoteTimer);
  clearTimeout(qs.priceTimer);
  qs.searching = false;
  // every listing (EODHD's search, 1 call): after a pause, when what the phone knows is thin
  if (qs.q.length >= 2 && qs.local.length < 8 && state.provider?.kind === 'eodhd') {
    qs.searching = true;
    qs.remoteTimer = setTimeout(async () => {
      try {
        const hits = await state.provider.search(qs.q);
        if (seq !== qs.seq) return;
        qs.remote = qsRank(hits, qs.q).slice(0, 12).map((h) => { if (!state.meta[h.code]) state.meta[h.code] = h; return { code: h.code, name: h.name }; });
      } catch { /* what's known stays */ }
      if (seq !== qs.seq) return;
      qs.searching = false;
      qsRender();
      qsPrices(qsShown());
    }, 400);
  }
  qsRender();
  qs.priceTimer = setTimeout(() => { if (seq === qs.seq) qsPrices(qsShown()); }, 250);
}
function bindQuickSearch() {
  const sh = $('#qsSheet');
  $('#qsBtn').addEventListener('click', qsShow);
  $('#qsInput').addEventListener('input', (e) => qsType(e.target.value));
  $('#qsInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const best = [...document.querySelectorAll('#qsList .qs-row')].at(-1); if (best && qs.q) qsPick(best.dataset.qsCode, true); }
    else if (e.key === 'Escape') qsHide();
  });
  sh.addEventListener('click', (e) => {
    if (e.target.classList.contains('qs-scrim')) { qsHide(); return; }
    const add = e.target.closest('[data-qs-add]');
    if (add) { addToList(add.dataset.qsAdd); qsRender(); return; }
    const rm = e.target.closest('[data-qs-rm]');
    if (rm) { removeFromList(rm.dataset.qsRm); qsRender(); return; }
    if (e.target.closest('[data-qs-clear]')) { store.set(searchesKey(), []); qsRender(); return; }
    const row = e.target.closest('[data-qs-code]');
    if (row) qsPick(row.dataset.qsCode, !!qs.q || row.classList.contains('qs-chip'));
  });
  // a drag down on the sheet's top closes it
  let y0 = null;
  const top = $('#qsSheet .qs-grab');
  top.addEventListener('pointerdown', (e) => { y0 = e.clientY; top.setPointerCapture(e.pointerId); });
  top.addEventListener('pointermove', (e) => { if (y0 != null) $('#qsSheet .qs-panel').style.transform = `translateY(${Math.max(0, e.clientY - y0)}px)`; });
  const end = (e) => { if (y0 == null) return; const dy = e.clientY - y0; y0 = null; $('#qsSheet .qs-panel').style.transform = ''; if (dy > 80) qsHide(); };
  top.addEventListener('pointerup', end);
  top.addEventListener('pointercancel', end);
  // the keyboard: the sheet's bottom rides on it (iOS doesn't move fixed elements up for it)
  const vv = window.visualViewport;
  if (vv) {
    const fit = () => {
      const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      sh.style.setProperty('--kb', `${kb}px`);
      sh.style.setProperty('--vt', `${Math.max(0, vv.offsetTop)}px`); // iOS scrolls the page up for the keyboard
      sh.classList.toggle('kb', kb > 80);
    };
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
  }
}

// ---------------------------------------------------------------- watchlist sparklines
const sparks = new Map(); // code -> { time, closes } (the last 20 daily closes)
let sparkBusy = false;
async function loadSparks(codes) {
  if (sparkBusy || !state.provider) return;
  const todo = codes.filter((c) => !sparks.has(c)).slice(0, 40);
  if (!todo.length) return;
  sparkBusy = true;
  const prov = state.provider;
  const job = busyStart('list', 'sparks', (x) => `Loading charts · ${x.done} of ${x.total}`, { total: todo.length });
  let done = 0;
  // four at a time (each is one daily-history request, cached at the relay)
  const one = async (code) => {
    try {
      const d = await prov.raw(code, 'd', { why: 'sparks', short: true });
      if (prov !== state.provider) return;
      if (!rsOwn.has(code) && !(code.endsWith('.US') && rsScores?.scores?.[ticker(code)] != null)) {
        const sc = rsScoreFromRows(d);
        if (sc != null) rsOwn.set(code, sc);
      }
      ownStats.set(code, statsFromRows(d));
      const q = state.quotes.get(code);
      if (q && prov.fixPrev) await prov.fixPrev(q); // a quote that came before its history: its change, if EODHD sent 0
      const tail = d.slice(-20);
      sparks.set(code, { time: tail[tail.length - 1]?.time ?? 0, closes: tail.map((r) => r.close) });
    } catch {
      sparks.set(code, null);
    }
  };
  const queue = [...todo];
  await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) { await one(queue.shift()); job.step(++done); } }));
  sparkBusy = false;
  job.end();
  // always draw again: this also starts the rows that came on screen (or a list that loaded) while these were loading
  if (prov === state.provider) renderWatchlist();
}
/** A 52 x 18 line of the last 20 closes (the latest price last), green if up over the span, red if down. */
function sparkline(code, q) {
  const s = sparks.get(code);
  if (s === undefined) return '<span class="wl-spark"><span class="sk sk-spark"></span></span>'; // still loading
  if (!s?.closes?.length) return '<span class="wl-spark"></span>';
  const c = [...s.closes];
  if (q && Number.isFinite(q.price)) {
    if (q.time && q.time >= s.time + 86400) c.push(q.price); else c[c.length - 1] = q.price;
  }
  const w = 52;
  const h = 18;
  const lo = Math.min(...c);
  const hi = Math.max(...c);
  const y = (v) => (hi > lo ? 1.5 + (h - 3) * (1 - (v - lo) / (hi - lo)) : h / 2);
  const x = (k) => (c.length > 1 ? (k * w) / (c.length - 1) : w / 2);
  const pts = c.map((v, k) => `${x(k).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const color = c[c.length - 1] >= c[0] ? TH.up : TH.down;
  if (studio()) { // a quiet grey line; only today's point in green or coral
    return `<span class="wl-spark"><svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">
    <polyline points="${pts}" fill="none" stroke="${TH.faint}" stroke-opacity=".7" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${x(c.length - 1).toFixed(1)}" cy="${y(c[c.length - 1]).toFixed(1)}" r="2.2" fill="${color}"/></svg></span>`;
  }
  return `<span class="wl-spark"><svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">
    <polygon points="0,${h} ${pts} ${w},${h}" fill="${withAlpha(color, 0.12)}"/>
    <polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${x(c.length - 1).toFixed(1)}" cy="${y(c[c.length - 1]).toFixed(1)}" r="1.8" fill="${color}"/></svg></span>`;
}
/** Where the price sits in the day's range, as a thin bar under it. */
function dayRange(q) {
  if (!q || !(q.high > q.low) || !Number.isFinite(q.price)) return '';
  const pos = Math.max(0, Math.min(100, ((q.price - q.low) / (q.high - q.low)) * 100));
  return `<i class="dr" title="Day's range ${esc(fmtNum(q.low, precisionOf(q.code || state.code, q.low)))} to ${esc(fmtNum(q.high, precisionOf(q.code || state.code, q.high)))}"><b style="left:${pos.toFixed(1)}%"></b></i>`;
}

// ---------------------------------------------------------------- index lists (S&P 500, S&P 400)
const INDEX_LISTS = [['sp500', 'S&P 500'], ['sp400', 'S&P 400']];
const INDEX_CHECK = 12 * 3600e3; // members are read again (from Wikipedia, through the relay) after 12 hours
let indexTimer = null;
/** The S&P 500 and S&P 400 as read-only lists; a member that joined in the last 30 days is marked "new". */
async function loadIndexes() {
  clearTimeout(indexTimer);
  const prov = state.provider;
  if (prov?.kind !== 'eodhd') return;
  const lists = [];
  for (const [which, name] of INDEX_LISTS) {
    let kept = store.get('index.' + which, null);
    // (a copy kept from before the members carried their industry is read again)
    if (!kept || Date.now() - kept.at > INDEX_CHECK || Object.values(kept.members || {})[0]?.length < 3) {
      const job = busyStart('list', 'index', `Loading the ${name} list\u2026`, { retry: loadIndexes });
      try {
        const r = await prov.get('/index', { which, v: 2 }); // v: a new address, past copies the browser kept without the industries
        job.end();
        if (prov !== state.provider) return;
        const before = kept?.members ? new Set(Object.keys(kept.members)) : null;
        const now = Object.keys(r.members || {});
        const added = { ...(kept?.added || {}) };
        if (before) {
          const joined = now.filter((t) => !before.has(t));
          const left = [...before].filter((t) => !r.members[t]);
          for (const t of joined) added[t] = Date.now();
          if (joined.length || left.length) {
            toast(`${name} changed: ${joined.length ? `added ${joined.join(', ')}` : ''}${joined.length && left.length ? '; ' : ''}${left.length ? `removed ${left.join(', ')}` : ''}`, 15000);
          }
        }
        for (const t of Object.keys(added)) if (Date.now() - added[t] > 30 * 86400e3 || !r.members[t]) delete added[t];
        kept = { at: Date.now(), readAt: r.readAt, members: r.members, added };
        store.set('index.' + which, kept);
      } catch (err) {
        job.end(kept ? null : err);
        if (!kept) continue; // no list yet; try again at the next check
      }
    }
    const notes = {};
    const codes = Object.keys(kept.members).sort().map((t) => {
      const code = codeOf(t);
      const [co, sector, group] = kept.members[t];
      if (group) groupOf[code] = group;
      state.indexMeta[code] = { code, name: co, exchange: 'US', type: 'Common Stock', currency: 'USD' };
      sectorOf[code] = sector;
      notes[code] = { title: `${co} · ${sector}`, ...(kept.added?.[t] ? { badge: 'new', badgeClass: 'up', title: `${co} · ${sector} · joined the ${name} ${fmtWhen(kept.added[t] / 1000, { withTime: false })}` } : {}) };
      return code;
    });
    lists.push({ id: 'index:' + which, name, codes, readonly: true, notes, follows: `the ${name} (members checked twice a day)` });
  }
  if (prov !== state.provider) return;
  state.indexLists = lists;
  $('#heatBtn').hidden = !lists.length;
  if (String(state.lists.active).startsWith('group:') && !state.groupList) {
    const name = state.lists.active.slice(6);
    if (rsScores?.scores) openGroup(name); else state.pendingGroup = name;
  }
  renderWatchlist();
  if ($('#heatDlg')?.open) renderHeat();
  if (studio() && !state.hovering) renderStory();
  if (activeList().id?.startsWith('index:')) pollQuotes();
  indexTimer = setTimeout(loadIndexes, 3 * 3600e3);
}

// ---------------------------------------------------------------- big lists: what's on screen goes first
const BIG = 80; // a list longer than this draws only the rows on screen, and streams and polls only those
const isBig = () => activeList().codes.length > BIG;
let rowH = 40;
let scrollRaf = 0;
let scrollSettle = null;
let lastPoll = 0;
function onListScroll() {
  if (!isBig()) return;
  if (!scrollRaf) scrollRaf = requestAnimationFrame(() => { scrollRaf = 0; renderWatchlist(); });
  clearTimeout(scrollSettle);
  scrollSettle = setTimeout(() => {
    // the rows now on screen: stream them, fetch their sparklines, and their quotes if the last poll is 15 s old
    updateLiveCodes();
    if (Date.now() - lastPoll > 15e3) pollQuotes();
  }, 600);
}
/** Every stock in a big list, a delayed quote at most every 30 minutes while the market is open (12 hours when closed). */
let sweeping = false;
async function sweepQuotes(list) {
  const prov = state.provider;
  if (sweeping || prov?.kind !== 'eodhd') return;
  const key = 'sweep.' + list.id;
  const kept = store.get(key, null);
  const open = marketStatus('us').open;
  if (kept?.quotes) for (const q of kept.quotes) if (!state.quotes.has(q.code)) state.quotes.set(q.code, q);
  if (kept && Date.now() - kept.at < (open ? 30 * 60e3 : 12 * 3600e3)) return;
  sweeping = true;
  const got = [];
  let job = null;
  try {
    const todo = list.codes.filter((c) => !isLive(c));
    job = busyStart('list', 'sweep', (x) => `Updating prices · ${x.done} of ${x.total}`, { total: todo.length });
    for (let i = 0; i < todo.length; i += 15) {
      const qs = await prov.quotes(todo.slice(i, i + 15), 'sweep').catch(() => []);
      job.step(Math.min(i + 15, todo.length));
      if (prov !== state.provider) return;
      for (const q of qs) {
        got.push(q);
        if (!isLive(q.code)) state.quotes.set(q.code, q);
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (got.length) store.set(key, { at: Date.now(), quotes: got.map(({ code, price, prevClose, change, changeP, open: o, high, low, volume, time }) => ({ code, price, prevClose, change, changeP, open: o, high, low, volume, time })) });
  } finally {
    sweeping = false;
    job?.end();
  }
  renderWatchlist();
}

// ---------------------------------------------------------------- leader scanner (watchlist filters and Scan columns)
state.scan = { view: 'price', rs80: false, near: false, above50: false, bo: false, sector: '', ...store.get('scan', {}) };
const sectorOf = {}; // code -> GICS sector, from the index lists
const ownStats = new Map(); // code -> { hi, sma50, adr } from its own daily rows (loaded with its sparkline)
/** 52-week high, 50-day average and ADR% (the 20-day average of high/low - 1) from split-adjusted daily rows. */
function statsFromRows(d) {
  const r = splitAdjusted(d);
  if (!r?.length) return null;
  const last = r.slice(-252);
  const hi = Math.max(...last.map((x) => x.high).filter((v) => v > 0));
  const c50 = r.slice(-50).map((x) => x.close);
  const t20 = r.slice(-20).filter((x) => x.high > 0 && x.low > 0);
  return {
    hi: Number.isFinite(hi) ? hi : null,
    sma50: c50.length === 50 ? c50.reduce((a, b) => a + b, 0) / 50 : null,
    adr: t20.length >= 10 ? (t20.reduce((a, x) => a + x.high / x.low, 0) / t20.length - 1) * 100 : null,
  };
}
/** What the scanner knows about a stock: % off its 52-week high, above its 50-day, ADR%, days to earnings. */
function scanStats(code) {
  const q = state.quotes.get(code);
  const own = ownStats.get(code);
  const st = code.endsWith('.US') ? rsScores?.stats?.[ticker(code)] : null;
  const price = q && Number.isFinite(q.price) ? q.price : st?.[0] ?? null;
  const hi0 = st?.[1] ?? own?.hi ?? null;
  const ma50 = st?.[2] ?? own?.sma50 ?? null;
  const hi = hi0 != null && price != null ? Math.max(hi0, price) : hi0;
  const e = state.earnings.get(code);
  const ed = e ? daysUntil(e.date) : null;
  return {
    offHigh: price != null && hi ? (price / hi - 1) * 100 : null,
    above50: price != null && ma50 ? price > ma50 : null,
    adr: own?.adr ?? null,
    earnDays: ed != null && ed >= 0 ? ed : null,
    earn: e,
  };
}
const scanFiltering = () => state.scan.rs80 || state.scan.near || state.scan.above50 || state.scan.bo || !!state.scan.sector;
function scanCells(code) {
  const s = scanStats(code);
  const off = s.offHigh;
  const offCls = off == null ? '' : off >= -5 ? 'up' : off < -25 ? 'down' : '';
  const ed = s.earnDays;
  return `<span class="num sc-off ${offCls}" title="${off == null ? '52-week high loads with the row' : `${fmtPct(off)} from the 52-week high${s.above50 == null ? '' : s.above50 ? ', above its 50-day average' : ', below its 50-day average'}`}">${off == null ? '·' : off > -0.05 ? 'High' : fmtPct(off)}${s.above50 == null ? '' : `<i class="sc-50 ${s.above50 ? 'on' : ''}" title="${s.above50 ? 'Above' : 'Below'} its 50-day average"></i>`}</span>
      <span class="num sc-adr" title="ADR%: the average daily range over 20 days, for sizing positions and stops">${s.adr == null ? '·' : s.adr.toFixed(1) + '%'}</span>
      <span class="num sc-earn${ed != null && ed <= 7 ? ' soon' : ''}" title="${s.earn ? esc(`Earnings ${fmtDate(s.earn.date)}${HOUR[s.earn.hour] ? ', ' + HOUR[s.earn.hour] : ''}`) : 'No earnings date in the next 4 months'}">${ed == null ? '—' : ed === 0 ? 'Today' : ed + 'd'}</span>`;
}
let scanHeadView = null;
let scanSectors = '';
/** The bar above the list: Prices / Scan, the filters, the sector menu (index lists) and the count. */
function renderScanBar(list) {
  const f = state.scan;
  for (const b of $$('#wlFilter [data-view]')) b.setAttribute('aria-pressed', String(b.dataset.view === f.view));
  for (const b of $$('#wlFilter [data-f]')) b.setAttribute('aria-pressed', String(!!f[b.dataset.f]));
  const sectors = [...new Set(list.codes.map((c) => sectorOf[c]).filter(Boolean))].sort();
  const sel = $('#wlSector');
  const key = sectors.join('|');
  if (key !== scanSectors) {
    scanSectors = key;
    sel.innerHTML = '<option value="">All sectors</option>' + sectors.map((s) => `<option>${esc(s)}</option>`).join('');
  }
  sel.hidden = !sectors.length;
  if (f.sector && !sectors.includes(f.sector)) f.sector = '';
  sel.value = f.sector;
  sel.classList.toggle('on', !!f.sector);
  const view = list.ext ? 'ext' : f.view;
  if (scanHeadView !== view) {
    scanHeadView = view;
    $('.wl-cols').innerHTML = view === 'ext'
      ? `<button data-sort="sym">Symbol</button><button data-sort="extp" title="The latest pre-market or after-hours price">Ext price</button><button data-sort="extc" title="Move from the regular close">Ext %</button><button data-sort="chgp" title="The regular session's change">Day %</button><button data-sort="rs" title="RS Rating, 1 to 99">RS</button>`
      : f.view === 'scan'
      ? '<button data-sort="sym">Symbol</button><button data-sort="offhi" title="% from the 52-week high; the dot is filled when the price is above its 50-day average">Off high</button><button data-sort="adr" title="Average daily range over 20 days">ADR%</button><button data-sort="earn" title="Days to the next earnings report">Earns</button><button data-sort="rs" title="RS Rating, 1 to 99">RS</button>'
      : '<button data-sort="sym">Symbol</button><span class="wl-h-spark" title="The last 20 trading days">20D</span><button data-sort="last">Last</button><button data-sort="chgp">Chg%</button><button data-sort="rs" title="RS Rating, 1 to 99: 12-month relative strength ranked among the S&amp;P 500 and S&amp;P 400">RS</button>';
    for (const h of $$('.wl-cols [data-sort]')) h.dataset.dir = state.sort.key === h.dataset.sort ? (state.sort.dir > 0 ? 'asc' : 'desc') : '';
  }
  $('#wlRows').classList.toggle('scan', view !== 'price');
  $('.wl-cols').classList.toggle('scan', view !== 'price');
  $('#wlFilter').hidden = !!list.ext;
  $('#wlRows').classList.toggle('ext', view === 'ext');
  $('.wl-cols').classList.toggle('ext', view === 'ext');
}
function bindScanBar() {
  $('#wlFilter').addEventListener('click', (e) => {
    const v = e.target.closest('[data-view]');
    const fb = e.target.closest('[data-f]');
    if (v) {
      state.scan.view = v.dataset.view;
      if (['offhi', 'adr', 'earn', 'last', 'chgp'].includes(state.sort.key)) state.sort = { key: null, dir: -1 };
    } else if (fb) {
      state.scan[fb.dataset.f] = !state.scan[fb.dataset.f];
      $('#wlRows').scrollTop = 0;
    } else return;
    store.set('scan', state.scan);
    renderWatchlist();
    updateLiveCodes();
  });
  $('#wlSector').addEventListener('change', (e) => {
    state.scan.sector = e.target.value;
    store.set('scan', state.scan);
    $('#wlRows').scrollTop = 0;
    renderWatchlist();
    updateLiveCodes();
  });
}

// ---------------------------------------------------------------- market health (top bar)
const HEALTH = [['SPY.US', 'S&P 500'], ['QQQ.US', 'Nasdaq 100'], ['IWM.US', 'Russell 2000']];
let health = null;
let healthTimer = null;
/** IBD-style distribution days in the last 25 sessions: down 0.2% or more on higher volume, unless a 5% rally since. */
function distributionDays(bars) {
  const out = [];
  const n = bars.length;
  for (let i = Math.max(1, n - 25); i < n; i++) {
    const b = bars[i];
    const p = bars[i - 1];
    if (!(b.close / p.close - 1 <= -0.002 && b.volume > p.volume && p.volume > 0)) continue;
    let rally = false;
    for (let k = i + 1; k < n; k++) if (bars[k].close >= b.close * 1.05) { rally = true; break; }
    if (!rally) out.push(b.time);
  }
  return out;
}
const healthQ = new Map(); // the market health's own quotes (kept, so a closed market isn't asked again)
async function loadHealth() {
  clearTimeout(healthTimer);
  const prov = state.provider;
  if (prov?.kind !== 'eodhd') { $('#mktHealth').hidden = true; return; }
  if (away()) { missed.add(loadHealth); return; }
  try {
    const due = HEALTH.map(([c]) => c).filter((c) => needsQuote(c, healthQ.get(c)));
    const [rows, got] = await Promise.all([
      Promise.all(HEALTH.map(([c]) => prov.raw(c, 'd', { why: 'health' }).catch(() => null))),
      due.length ? prov.quotes(due, 'health').catch(() => []) : [],
    ]);
    for (const q of got) healthQ.set(q.code, q);
    const qs = [...healthQ.values()];
    if (prov !== state.provider) return;
    const idx = {};
    HEALTH.forEach(([code, name], j) => {
      if (!rows[j]?.length) return;
      const bars = buildBars(rows[j], TIMEFRAMES.D, { kind: 'us', adjusted: true }).map((b) => ({ ...b }));
      const q = qs.find((x) => x.code === code);
      if (q && Number.isFinite(q.price) && q.time) {
        const day = etDay(q.time);
        const last = bars[bars.length - 1];
        if (day > last.time) bars.push({ time: day, open: q.open, high: q.high, low: q.low, close: q.price, volume: q.volume || 0, live: true });
        else if (day === last.time) last.close = q.price;
      }
      const c = bars.map((b) => b.close);
      const avg = (k) => (c.length >= k ? c.slice(-k).reduce((a, b) => a + b, 0) / k : null);
      const close = c[c.length - 1];
      idx[ticker(code)] = { name, close, prev: c[c.length - 2], sma50: avg(50), sma200: avg(200), dd: distributionDays(bars), asOf: bars[bars.length - 1].time };
    });
    health = idx;
  } catch { /* the next check */ }
  renderHealth();
  healthTimer = setTimeout(loadHealth, 5 * 60e3);
}
function healthStatus() {
  const spy = health?.SPY;
  if (!spy?.sma200) return null;
  const dd = Math.max(spy.dd.length, health.QQQ?.dd.length || 0);
  const br = rsScores?.breadth?.n ? (rsScores.breadth.above50 / rsScores.breadth.n) * 100 : null;
  const why = [];
  if (spy.close < spy.sma200) why.push('SPY is below its 200-day average');
  if (spy.close < spy.sma50) why.push('SPY is below its 50-day average');
  if (dd >= 5) why.push(`${dd} distribution days in the last 25 sessions`);
  if (br != null && br < 40) why.push(`only ${Math.round(br)}% of the S&P 500 and 400 are above their 50-day`);
  const status = spy.close < spy.sma200 ? ['Correction', 'down'] : why.length ? ['Under pressure', 'warn'] : ['Uptrend', 'up'];
  if (!why.length) why.push('SPY above its 50 and 200-day averages', `${dd} distribution day${dd === 1 ? '' : 's'}`, br != null ? `${Math.round(br)}% of members above their 50-day` : '');
  return { label: status[0], cls: status[1], why: why.filter(Boolean), dd, br };
}
const trendCls = (x) => (!x?.sma200 ? '' : x.close >= x.sma50 && x.close >= x.sma200 ? 'up' : x.close >= x.sma200 ? 'warn' : 'down');
function renderHealth() {
  const el = $('#mktHealth');
  const st = healthStatus();
  if (!st) { el.hidden = true; return; }
  el.hidden = false;
  el.className = `mkt-health ${st.cls}`;
  el.innerHTML = `<i class="mh-dot"></i><b>${st.label}</b>`
    + `<span class="mh-idx">${['SPY', 'QQQ', 'IWM'].filter((t) => health[t]).map((t) => `<span class="${trendCls(health[t])}">${t}${health[t].close >= (health[t].sma50 || 0) ? '▲' : '▼'}</span>`).join('')}</span>`
    + (st.br != null ? `<span class="mh-b">${Math.round(st.br)}% &gt;50d</span>` : '')
    + `<span class="mh-b">D-days ${st.dd}</span>`;
  el.title = `${st.label}: ${st.why.join('; ')}`;
  if (openMenu?.el === $('#healthMenu')) renderHealthMenu();
}
function renderHealthMenu() {
  const st = healthStatus();
  if (!st) return;
  const pct = (a, b) => (a && b ? fmtPct((a / b - 1) * 100) : '—');
  const cls = (a, b) => (a && b ? (a >= b ? 'up' : 'down') : '');
  const b = rsScores?.breadth;
  $('#healthMenu').innerHTML = `<div class="mh-head"><span class="mh-pill ${st.cls}"><i class="mh-dot"></i>${st.label}</span><small>${esc(st.why.join(' · '))}</small></div>
    <table class="mh-table"><thead><tr><th></th><th>Last</th><th>vs 50-day</th><th>vs 200-day</th><th title="Distribution days in the last 25 sessions">D-days</th></tr></thead><tbody>
    ${['SPY', 'QQQ', 'IWM'].filter((t) => health[t]).map((t) => { const x = health[t]; return `<tr><td><b>${t}</b><small>${esc(x.name)}</small></td><td>${fmtNum(x.close, 2)}</td><td class="${cls(x.close, x.sma50)}">${pct(x.close, x.sma50)}</td><td class="${cls(x.close, x.sma200)}">${pct(x.close, x.sma200)}</td><td class="${x.dd.length >= 5 ? 'down' : ''}">${x.dd.length}</td></tr>`; }).join('')}
    </tbody></table>
    ${b?.n ? `<div class="mh-breadth"><div><span>S&amp;P 500 + 400 above their 50-day</span><b>${Math.round((b.above50 / b.n) * 100)}%</b></div><i><b style="width:${((b.above50 / b.n) * 100).toFixed(1)}%"></b></i>
      <div><span>above their 200-day</span><b>${Math.round((b.above200 / b.n) * 100)}%</b></div><i><b style="width:${((b.above200 / b.n) * 100).toFixed(1)}%"></b></i>
      <small>${b.above50} and ${b.above200} of ${b.n} members, at the close ${esc(fmtDate(rsScores.asOf))}</small></div>` : ''}
    <p class="mh-note">Uptrend: SPY above its 50 and 200-day averages, under 5 distribution days (down 0.2%+ on higher volume, last 25 sessions, using SPY and QQQ volume) and at least 40% of members above their 50-day. Below the 200-day: correction. Anything between: under pressure. A rule of thumb for whether breakouts tend to work, not a forecast.</p>`;
}

// ---------------------------------------------------------------- breakouts
/**
 * Daily and weekly charts: a close above the base high (the highest high of the prior 30 days or 10 weeks, set at
 * least 5 bars before, so a base rather than a run) in the upper half of its bar, on 1.4x the 50-bar average volume.
 * Only the first close through each pivot is marked.
 */
function breakoutBars(bars, vma) {
  const n = state.tf === 'D' ? 30 : state.tf === 'W' ? 10 : 0;
  const out = [];
  if (!n) return out;
  for (let i = n + 1; i < bars.length; i++) {
    const b = bars[i];
    let hi = -Infinity;
    let at = -1;
    for (let k = i - n; k < i; k++) if (bars[k].high >= hi) { hi = bars[k].high; at = k; }
    if (at > i - 5) continue; // the high was made just now: a run, not a base
    if (!(b.close > hi) || !(bars[i - 1].close <= hi)) continue;
    const range = b.high - b.low;
    if (range > 0 && (b.close - b.low) / range < 0.5) continue;
    if (!(vma[i] > 0) || b.volume < 1.4 * vma[i]) continue;
    out.push({ i, pivot: hi, rv: b.volume / vma[i] });
  }
  return out;
}
function drawBreakouts(times, vma) {
  if (!boMarks) return;
  const show = settings.breakouts !== false && state.hasVol && (state.tf === 'D' || state.tf === 'W');
  state.breakouts = show ? breakoutBars(state.bars, vma) : [];
  setMarkersSafe(boMarks, studio() ? [] : state.breakouts.map((x) => ({
    time: times[x.i], position: 'belowBar', shape: 'arrowUp', color: '#7c4dff', size: 0.9, text: 'BO',
  })));
}
/**
 * A member taking out its 52-week high on volume: in the last session (the relay's figures: that day's high made the
 * 52-week high, the close in the upper half, volume 1.4x the 50-day average), or today while the market is open (a
 * fresh quote above yesterday's 52-week high, in the upper half, on 1.4x the volume expected by this time of day).
 */
function breakoutOf(code) {
  const st = code.endsWith('.US') ? rsScores?.stats?.[ticker(code)] : null;
  if (!st || !st[1] || !st[7]) return null;
  const [close, hi, , , high, low, vol, avgVol] = st;
  const q = state.quotes.get(code);
  const upper = (c, h, l) => !(h > l) || (c - l) / (h - l) >= 0.5;
  const now = Date.now() / 1000;
  if (q && marketStatus('us').open && q.time && etDay(q.time) === etDay(now) && Number.isFinite(q.high)) {
    const mins = etParts(Date.now()).mins - 570;
    const pace = Math.max(0.15, Math.min(1, mins / 390));
    if (q.high > hi && upper(q.price, q.high, q.low) && q.volume >= 1.4 * avgVol * pace) return { when: 'today', rv: q.volume / (avgVol * pace) };
    return null;
  }
  if (high && high >= hi && upper(close, high, low) && vol >= 1.4 * avgVol) return { when: fmtDate(rsScores.asOf), rv: vol / avgVol };
  return null;
}
function boBadge(code) {
  const b = breakoutOf(code);
  if (!b) return '';
  return `<span class="wl-bo" title="Breakout ${b.when === 'today' ? 'today' : 'on ' + esc(b.when)}: a new 52-week high on ${b.rv.toFixed(1)}x average volume, closing in the upper half of the day">BO</span>`;
}

// ---------------------------------------------------------------- the list pager on the chart (phone): ‹ 3 of 42 ›
function renderPager() {
  const el = $('#pager');
  const codes = sortedCodes();
  const i = codes.indexOf(state.code);
  if (!isPhone() || codes.length < 2) { el.hidden = true; return; }
  el.hidden = false;
  $('#pagerTxt').textContent = i < 0 ? `${codes.length} in ${activeList().name}` : `${i + 1} of ${codes.length}`;
  el.title = `${activeList().name}${scanFiltering() ? ' (filtered)' : ''}: swipe the chart's top strip, or tap the arrows`;
}
function bindPager() {
  $('#pager').addEventListener('click', (e) => {
    const b = e.target.closest('[data-step]');
    if (b) moveSelection(Number(b.dataset.step));
  });
  // a quick sideways swipe across the legend strip at the top of the chart moves through the list
  const strip = $('.legend');
  let t0 = null;
  strip.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    t0 = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, at: Date.now() } : null;
  }, { passive: true });
  strip.addEventListener('touchend', (e) => {
    if (!t0) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - t0.x;
    const dy = t.clientY - t0.y;
    const quick = Date.now() - t0.at < 700;
    t0 = null;
    if (quick && Math.abs(dx) > 50 && Math.abs(dy) < 40) {
      $('#chart').classList.add(dx < 0 ? 'swipe-next' : 'swipe-prev');
      setTimeout(() => $('#chart').classList.remove('swipe-next', 'swipe-prev'), 260);
      moveSelection(dx < 0 ? 1 : -1);
    }
  }, { passive: true });
}

// ---------------------------------------------------------------- Today: market, books, stops, earnings, movers
let todayTimer = null;
let todayData = null; // { weekly: Map code -> weeklyExit }
let todayAt = 0;
const todayOpen = () => $('#todayDlg').open || document.querySelector('.app.m-today') != null;
function holdingCodes() {
  return [...new Set((state.book?.books || []).flatMap((b) => Object.keys(b.holdings)))].map(codeOf);
}
/** Quotes for everything you hold, and each weekly holding's stop and momentum. */
async function loadToday() {
  clearTimeout(todayTimer);
  const prov = state.provider;
  if (prov?.kind !== 'eodhd' || !state.book) { renderToday(); return; }
  renderToday();
  if (away()) { missed.add(loadToday); return; } // nothing while hidden: at once when it's back
  const job = busyStart('today', 'today', 'Updating\u2026', { retry: loadToday });
  let jobErr = null;
  const codes = [...new Set([...holdingCodes(), benchCode()])].filter((c) => needsQuote(c));
  try {
    const qs = codes.length ? await prov.quotes(codes, 'today') : [];
    for (const q of qs) if (!isLive(q.code)) state.quotes.set(q.code, q);
  } catch (err) { jobErr = err; /* the figures already held */ }
  try {
    const spy = splitAdjusted(await prov.raw(benchCode(), 'd'));
    todayData = { weekly: new Map(), spy };
    for (const b of state.book.books.filter((x) => x.kind === 'weekly')) {
      for (const [t, lot] of Object.entries(b.lots)) {
        const code = codeOf(t);
        try {
          const raw = await prov.raw(code, 'd');
          noteSplits(code, raw, { quiet: true });
          const rows = splitAdjusted(raw);
          const signal = state.book.entries[t]?.signal || (lot.since ? new Date((lot.since - 86400) * 1000).toISOString().slice(0, 10) : null);
          const x = weeklyExit(rows, signal, spy);
          if (x) todayData.weekly.set(code, { ...x, book: b.label });
        } catch { /* skip this one */ }
      }
    }
  } catch { /* SPY's history didn't load */ }
  if (!jobErr) todayAt = Date.now();
  renderToday();
  job.end(jobErr);
  renderFreshness();
  if (todayOpen()) todayTimer = setTimeout(loadToday, 60e3);
}
/** A book's (or a group's) value now, today's change, and since its first fill against SPY over the same days. */
function bookFigures(books) {
  let value = 0;
  let today = 0;
  let start = 0;
  let first = Infinity;
  let missing = 0;
  for (const b of books) {
    value += b.cash || 0;
    let flows = 0;
    for (const [t, fills] of Object.entries(b.fills || {})) {
      for (const f of fills) {
        flows += (f.side === 'buy' ? 1 : -1) * f.shares * f.price;
        first = Math.min(first, f.t);
      }
    }
    start += (b.cash || 0) + flows; // the cash before the first fill: today's cash plus what the fills spent
    for (const [t, shares] of Object.entries(b.holdings)) {
      const q = state.quotes.get(codeOf(t));
      if (!q || !Number.isFinite(q.price)) {
        const last = sparks.get(codeOf(t))?.closes?.at(-1); // its last daily close, when its sparkline has loaded
        if (Number.isFinite(last)) value += shares * last;
        missing++;
        continue;
      }
      value += shares * q.price;
      if (Number.isFinite(q.prevClose)) today += shares * (q.price - q.prevClose);
    }
  }
  const spyRows = todayData?.spy;
  const spyNow = state.quotes.get(benchCode())?.price ?? spyRows?.[spyRows.length - 1]?.close;
  let spyP = NaN;
  if (Number.isFinite(first) && spyRows?.length && Number.isFinite(spyNow)) {
    const r = spyRows.find((x) => x.time >= etDay(first));
    if (r) spyP = (spyNow / r.open - 1) * 100;
  }
  const sinceP = start > 0 ? (value / start - 1) * 100 : NaN;
  return { value, today, todayP: value - today > 0 ? (today / (value - today)) * 100 : NaN, start, first, sinceP, spyP, vs: sinceP - spyP, missing };
}
// ---------------------------------------------------------------- Studio: the morning brief
let buyPts = null; // { key, list: [{ code, type, weeks, depth, pivot, gap }] }
let buyPtsBusy = false;
/** Leaders (RS 85+, within 15% of the high) in a base, closest to its pivot first. Worked out once a trading day. */
async function loadBuyPoints() {
  const prov = state.provider;
  if (buyPtsBusy || prov?.kind !== 'eodhd' || !rsScores?.scores || !rsScores.stats) return;
  const key = rsScores.asOf;
  if (buyPts?.key === key) return;
  const kept = store.get('buypts', null);
  if (kept?.key === key) { buyPts = kept; renderToday(); return; }
  buyPtsBusy = true;
  try {
    const cands = Object.entries(rsScores.stats)
      .filter(([, st]) => st?.[0] > 0 && st[1] > 0 && st[0] / st[1] >= 0.85)
      .map(([t]) => ({ t, r: rsRating(codeOf(t))?.rating ?? 0 }))
      .filter((x) => x.r >= 85).sort((a, b) => b.r - a.r).slice(0, 16);
    const list = [];
    for (let k = 0; k < cands.length; k += 4) {
      await Promise.all(cands.slice(k, k + 4).map(async ({ t }) => {
        const code = codeOf(t);
        try {
          const rows = await prov.raw(code, 'd');
          const bars = buildBars(rows.slice(-420), TIMEFRAMES.D, { kind: 'us', adjusted: true });
          const b = findBases(bars, 'D').at(-1);
          const last = bars.at(-1)?.close;
          if (!b || b.broke || !(last > 0)) return;
          const gap = (b.pivot / last - 1) * 100;
          if (gap >= 0 && gap <= 8) list.push({ code, type: b.type, weeks: b.weeks, depth: b.depth, pivot: b.pivot, gap });
        } catch { /* skip this one */ }
      }));
      if (prov !== state.provider) return;
    }
    list.sort((a, b) => a.gap - b.gap);
    buyPts = { key, list: list.slice(0, 5) };
    store.set('buypts', buyPts);
  } finally {
    buyPtsBusy = false;
  }
  renderToday();
}
/** The brief: one sentence, three cards (the market, your books against SPY, the leaders nearest a buy point), then what's worth a look. */
function renderBrief(targets) {
  const open = marketStatus('us').open;
  const st = healthStatus();
  const date = new Intl.DateTimeFormat('en-US', { timeZone: tzName(), weekday: 'long', month: 'long', day: 'numeric' }).format(new Date());
  const books = state.book?.books || [];
  const all = books.length ? bookFigures(books) : null;
  const watch = [...(todayData?.weekly || new Map()).entries()].map(([code, x]) => {
    const price = state.quotes.get(code)?.price;
    return { code, x, away: Number.isFinite(price) ? (x.stop / price - 1) * 100 : NaN, momOk: x.mad == null || x.spyMad == null ? null : x.mad >= x.spyMad };
  }).filter((r) => (Number.isFinite(r.away) && r.away > -6) || r.momOk === false);
  const near = (buyPts?.list || []).filter((x) => x.gap <= 3);
  // the sentence
  const said = [];
  if (st) said.push(`The market is ${{ up: 'in a <em class="up">confirmed uptrend</em>', warn: '<em class="warn">under pressure</em>', down: 'in a <em class="down">correction</em>' }[st.cls]}.`);
  const then = [];
  if (all && Number.isFinite(all.vs)) then.push(`Your books are ${all.vs >= 0 ? 'ahead of' : 'behind'} SPY by ${Math.abs(all.vs).toFixed(1)} points`);
  if (watch.length) then.push(`<em class="own">${watch.length} weekly holding${watch.length === 1 ? ' is' : 's are'} near the stop</em>`);
  else if (near.length) then.push(`<em class="own">${near.length === 1 ? 'one leader sits' : `${near.length} leaders sit`} within 3% of a buy point</em>`);
  if (then.length) said.push(`${then.join(', and ')}.`.replace(/^./, (c) => c.toUpperCase()));
  let h = `<div class="br-date">${esc(date)} · ${open ? 'Market open' : 'Market closed'} <span class="td-fresh" id="todayFresh">${todayAt ? `Updated ${ago(todayAt)}` : ''}</span></div>`;
  h += `<h2 class="br-head">${said.join(' ') || 'Getting the day ready…'}</h2>`;
  h += newsLine();
  h += '<div class="br-cards">';
  // the market
  const spy = health?.SPY;
  const b = rsScores?.breadth;
  const lead = groupRanks()[0];
  h += `<section class="br-card"><h3>Market</h3>${st ? `<button class="br-status ${st.cls}" data-health><i class="mh-dot"></i>${esc(st.label)}</button>` : '<p class="br-empty">Loading…</p>'}<dl>
    ${spy?.sma200 ? `<div><dt>S&amp;P 500</dt><dd>${spy.close >= spy.sma50 && spy.close >= spy.sma200 ? 'above its 50 and 200-day' : spy.close >= spy.sma200 ? 'below its 50-day' : 'below its 200-day'}</dd></div>` : ''}
    ${b?.n ? `<div><dt>Above the 50-day</dt><dd>${Math.round((b.above50 / b.n) * 100)}% of stocks</dd></div>` : ''}
    ${st ? `<div><dt>Distribution days</dt><dd>${st.dd} in 25 sessions</dd></div>` : ''}
    ${lead ? `<div><dt>Leading group</dt><dd>${esc(lead.name)}</dd></div>` : ''}</dl></section>`;
  // your books against SPY
  if (all) {
    const groups = books.map((x) => ({ name: x.label, books: [x] }));
    const monthly = books.filter((x) => x.kind === 'monthly');
    if (monthly.length > 1) groups.push({ name: 'Monthly total', books: monthly, total: true });
    const money = (v) => `${v >= 0 ? '+' : '−'}$${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
    h += `<section class="br-card"><h3>Your books vs SPY</h3>
      <div class="br-big"><b class="${dirClass(all.sinceP)}">${fmtPct(all.sinceP)}${all.missing ? '<sup>*</sup>' : ''}</b><span>SPY ${fmtPct(all.spyP)} over the same days</span></div>
      <div class="br-today ${dirClass(all.today)}">${Number.isFinite(all.today) ? `${money(all.today)} ${open ? 'today' : 'last session'}` : ''}</div>
      <dl>${groups.map((g) => { const f = bookFigures(g.books); return `<div${g.total ? ' class="total"' : ''}><dt>${esc(g.name)}</dt><dd class="${dirClass(f.sinceP)}">${fmtPct(f.sinceP)}</dd><dd class="br-spy">SPY ${fmtPct(f.spyP)}</dd></div>`; }).join('')}</dl></section>`;
  } else {
    h += `<section class="br-card"><h3>Your books vs SPY</h3><p class="br-empty">${state.bookError === 'not-configured' ? 'Your books aren’t set up on the relay.' : 'Your books are loading…'}</p></section>`;
  }
  // the leaders nearest a buy point
  const p = (x) => precisionOf(x.code, x.pivot);
  h += `<section class="br-card"><h3>Closest to a buy point</h3>${buyPts
    ? (buyPts.list.length ? buyPts.list.slice(0, 3).map((x) => `<button class="br-pick" data-code="${esc(x.code)}"><span><b>${esc(ticker(x.code))}</b><small>${esc(x.type)} · ${x.weeks} weeks · −${Math.round(x.depth)}%</small></span><span class="br-gap"><b>${x.gap.toFixed(1)}% below</b><small>pivot ${fmtNum(x.pivot, p(x))}</small></span></button>`).join('')
      : '<p class="br-empty">No leader (RS 85+) is within 8% of a base’s pivot.</p>')
    : '<p class="br-empty">Looking for bases among the leaders…</p>'}</section>`;
  h += '</div>';
  // worth a look
  const chips = [];
  for (const r of watch) chips.push(`<button class="br-chip" data-code="${esc(r.code)}"><b>${esc(ticker(r.code))}</b> ${Number.isFinite(r.away) ? `${Math.abs(r.away).toFixed(1)}% above the stop` : 'momentum below SPY'}</button>`);
  const held = holdingCodes();
  for (const code of held) {
    const e = state.earnings.get(code);
    const d = e ? daysUntil(e.date) : -1;
    if (d >= 0 && d <= 5) chips.push(`<button class="br-chip" data-code="${esc(code)}"><b>${esc(ticker(code))}</b> reports ${d === 0 ? 'today' : d === 1 ? 'tomorrow' : `in ${d} days`}${HOUR[e.hour] ? `, ${esc(HOUR[e.hour])}` : ''}</button>`);
  }
  const moves = held.map((code) => ({ code, q: state.quotes.get(code) })).filter((r) => Math.abs(r.q?.changeP) >= 2).sort((a, c) => Math.abs(c.q.changeP) - Math.abs(a.q.changeP)).slice(0, 4);
  for (const r of moves) chips.push(`<button class="br-chip" data-code="${esc(r.code)}"><b>${esc(ticker(r.code))}</b> <span class="${dirClass(r.q.changeP)}">${fmtPct(r.q.changeP)}</span> ${open ? 'today' : 'last session'}</button>`);
  for (const code of held) {
    const r = rsRating(code);
    if (r && rsFading(code, r) != null) chips.push(`<button class="br-chip" data-code="${esc(code)}"><b>${esc(ticker(code))}</b> RS ${r.rating}, <span class="warn">fading</span></button>`);
  }
  h += `<h3 class="br-sec">Worth a look</h3>${chips.length ? `<div class="br-chips">${chips.slice(0, 12).join('')}</div>` : '<p class="br-empty">Nothing needs you: no holding is near its stop, reporting soon or moving 2% or more.</p>'}`;
  h += '<div class="br-links"><button class="td-link" data-earn-week>Earnings this week</button><button class="td-link" data-pf-open>Portfolio analytics</button><button class="td-link" data-heat>Sector heatmap</button></div>';
  if (all?.missing) h += `<p class="td-note">* ${all.missing} holding${all.missing === 1 ? ' has' : 's have'} no current price yet: counted at the last close where known, otherwise not at all.</p>`;
  h += '<p class="td-note">Book returns start from each book’s cash before its first fill, compared with the same cash put into SPY at that day’s open, valued now.</p>';
  for (const t of targets) t.innerHTML = h;
  if (!buyPts && rsScores?.scores) loadBuyPoints();
}
function renderToday() {
  const targets = [$('#todayBody'), $('#todayScreenBody')].filter(Boolean);
  if (studio()) { renderBrief(targets); return; }
  const open = marketStatus('us').open;
  const st = healthStatus();
  let h = `<div class="td-date">${esc(new Intl.DateTimeFormat('en-US', { timeZone: tzName(), weekday: 'long', month: 'long', day: 'numeric' }).format(new Date()))} · ${open ? 'Market open' : 'Market closed'} <span class="td-fresh" id="todayFresh">${todayAt ? `Updated ${ago(todayAt)}` : ''}</span></div>`;
  if (st) {
    h += `<button class="td-health ${st.cls}" data-health><i class="mh-dot"></i><b>${st.label}</b><span>${esc(st.why.join(' · '))}</span></button>`;
  }
  if (!state.book) {
    h += `<p class="td-empty">${state.bookError === 'not-configured' ? 'Your books aren’t set up on the relay.' : 'Your books are loading…'}</p>`;
    for (const t of targets) t.innerHTML = h;
    return;
  }
  const books = state.book.books;
  const groups = [...books.map((b) => ({ name: b.label, sub: b.kind === 'weekly' ? 'weekly' : 'monthly', books: [b] }))];
  const monthly = books.filter((b) => b.kind === 'monthly');
  if (monthly.length > 1) groups.push({ name: 'Monthly total', sub: `${monthly.length} books`, books: monthly, total: true });
  if (books.length > 1) groups.push({ name: 'All books', sub: `${books.length} books`, books, total: true });
  const money = (v) => (Number.isFinite(v) ? `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}` : '—');
  const signedMoney = (v) => (Number.isFinite(v) ? `${v >= 0 ? '+' : '−'}$${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}` : '—');
  h += `<div class="td-sec td-sec-cols"><span>Your books</span><span>Value · ${open ? 'today' : 'last session'}</span><span>Since start vs SPY</span></div><div class="td-books">`;
  for (const g of groups) {
    const f = bookFigures(g.books);
    h += `<div class="td-book${g.total ? ' total' : ''}"><div class="td-bn"><b>${esc(g.name)}</b><small>${esc(g.sub)}${Number.isFinite(f.first) ? ` · ${esc(fmtWhen(etDay(f.first), { withTime: false }).replace(/^\w+ /, ''))}` : ''}</small></div>
      <div class="td-bv"><b title="${f.missing ? `${f.missing} holding${f.missing === 1 ? '' : 's'} without a current price` : ''}">${money(f.value)}${f.missing ? '<sup>*</sup>' : ''}</b><small class="${dirClass(f.today)}">${signedMoney(f.today)} ${Number.isFinite(f.todayP) ? fmtPct(f.todayP) : ''}</small></div>
      <div class="td-bs" title="Since the first fill, against the same starting cash put into SPY at the open of that day"><span class="${dirClass(f.sinceP)}">${fmtPct(f.sinceP)}</span><small>SPY ${fmtPct(f.spyP)} · <span class="${dirClass(f.vs)}">${Number.isFinite(f.vs) ? `${f.vs >= 0 ? '+' : '−'}${Math.abs(f.vs).toFixed(1)} pts` : '—'}</span></small></div></div>`;
  }
  h += '</div>';
  // weekly holdings near the stop, or failing the momentum test
  const watch = [...(todayData?.weekly || new Map()).entries()].map(([code, x]) => {
    const price = state.quotes.get(code)?.price;
    return { code, x, price, away: Number.isFinite(price) ? (x.stop / price - 1) * 100 : NaN, momOk: x.mad == null || x.spyMad == null ? null : x.mad >= x.spyMad };
  }).filter((r) => (Number.isFinite(r.away) && r.away > -10) || r.momOk === false).sort((a, b) => b.away - a.away);
  h += `<div class="td-sec">Weekly holdings near the stop</div>`;
  h += watch.length ? `<div class="td-list">${watch.map((r) => `<button class="td-row" data-code="${esc(r.code)}">${avatar(r.code)}<span class="td-t"><b>${esc(ticker(r.code))}</b><small>${esc(r.x.book)} · stop ${fmtNum(r.x.stop, 2)}${r.momOk === false ? ' · momentum below SPY' : ''}</small></span><span class="td-v ${r.away > -5 ? 'down' : 'warn'}">${fmtPct(r.away)}<small>to the stop</small></span></button>`).join('')}</div>`
    : `<p class="td-empty">${todayData ? 'None within 10% of its stop, and every one passes the momentum test.' : 'Checking…'}</p>`;
  // earnings ahead for anything held
  const held = holdingCodes();
  const earn = held.map((code) => ({ code, e: state.earnings.get(code) })).filter((r) => r.e && daysUntil(r.e.date) >= 0 && daysUntil(r.e.date) <= 14)
    .sort((a, b) => a.e.date.localeCompare(b.e.date));
  h += `<div class="td-sec">Earnings in the next two weeks</div>`;
  h += earn.length ? `<div class="td-list">${earn.map((r) => { const d = daysUntil(r.e.date); const where = holdingsOf(state.book, r.code).map((x) => x.book.label).join(', '); return `<button class="td-row" data-code="${esc(r.code)}">${avatar(r.code)}<span class="td-t"><b>${esc(ticker(r.code))}</b><small>${esc(where)}</small></span><span class="td-v${d <= 3 ? ' warn' : ''}">${d === 0 ? 'Today' : d === 1 ? 'Tomorrow' : `${d} days`}<small>${esc(fmtDate(r.e.date))}${HOUR[r.e.hour] ? ', ' + esc(HOUR[r.e.hour]) : ''}</small></span></button>`; }).join('')}</div>`
    : `<p class="td-empty">${state.earningsReady ? 'No reports from your holdings in the next 14 days.' : 'Loading the earnings calendar…'}</p>`;
  // today's movers among the holdings
  const moves = held.map((code) => ({ code, q: state.quotes.get(code) })).filter((r) => Number.isFinite(r.q?.changeP)).sort((a, b) => b.q.changeP - a.q.changeP);
  if (moves.length) {
    const pick = [...moves.slice(0, 3), ...moves.slice(-3).reverse()].filter((r, i, a) => a.findIndex((x) => x.code === r.code) === i);
    h += `<div class="td-sec">Biggest moves in your books ${open ? 'today' : 'last session'}</div><div class="td-list">${pick.map((r) => `<button class="td-row" data-code="${esc(r.code)}">${avatar(r.code)}<span class="td-t"><b>${esc(ticker(r.code))}</b><small>${esc(metaOf(r.code).name || '')}</small></span><span class="td-v ${dirClass(r.q.changeP)}">${fmtPct(r.q.changeP)}<small>${fmtNum(r.q.price, precisionOf(r.code, r.q.price))}</small></span></button>`).join('')}</div>`;
  }
  h += '<button class="td-link" data-pf-open>Portfolio analytics <span>Each book\u2019s equity curve vs SPY, drawdown, win rate, sectors and closed trades</span></button>';
  h += '<button class="td-link" data-earn-week>Earnings this week and next <span>Reports from your holdings and lists, with your position and past beats</span></button>';
  h += '<button class="td-link" data-heat>Sector heatmap <span>S&amp;P 500 and 400 by sector, coloured by the day\u2019s change or RS</span></button>';
  if (groups.some((g) => bookFigures(g.books).missing)) h += '<p class="td-note">* Some holdings have no current price yet: they count at their last close where known, otherwise not at all.</p>';
  h += '<p class="td-note">Book returns start from each book’s cash before its first fill (today’s cash plus what its fills spent), compared with the same cash put into SPY at that day’s open.</p>';
  for (const t of targets) t.innerHTML = h;
}
function bindToday() {
  const open = () => {
    const d = $('#todayDlg');
    if (!d.open) d.showModal();
    loadToday();
  };
  $('#todayBtn').addEventListener('click', open);
  $('#todayClose').addEventListener('click', () => $('#todayDlg').close());
  $('#todayDlg').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
  for (const body of [$('#todayBody'), $('#todayScreenBody')]) {
    body.addEventListener('click', (e) => {
      const row = e.target.closest('[data-code]');
      if (row) {
        if ($('#todayDlg').open) $('#todayDlg').close();
        selectSymbol(row.dataset.code);
        document.dispatchEvent(new CustomEvent('chartdesk:open'));
        return;
      }
      if (e.target.closest('[data-news]')) { if ($('#todayDlg').open) $('#todayDlg').close(); openNewsFeed(); return; }
      if (e.target.closest('[data-pf-open]')) { if ($('#todayDlg').open) $('#todayDlg').close(); openPortfolio(); return; }
      if (e.target.closest('[data-heat]')) { if ($('#todayDlg').open) $('#todayDlg').close(); openHeat(); return; }
      if (e.target.closest('[data-earn-week]')) { if ($('#todayDlg').open) $('#todayDlg').close(); openEarnWeek(); return; }
      if (e.target.closest('[data-health]') && !$('#todayDlg').open) {
        renderHealthMenu();
        showMenu($('#healthMenu'), e.target.closest('[data-health]'));
      }
    });
  }
}

// ---------------------------------------------------------------- the earnings week
const ew = { week: 0, scope: 'mine' };
Object.assign(ew, store.get('earnWeek', {}));
const ewDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const addDays = (d, k) => new Date(Date.parse(d + 'T12:00:00Z') + k * 86400e3).toISOString().slice(0, 10);
const dowOf = (d) => new Date(d + 'T12:00:00Z').getUTCDay();
/** This week: today (in New York) to Friday; on a weekend, the coming week. Next week: the Monday to Friday after. */
function ewRange(week) {
  let from = ewDay.format(new Date());
  const dow = dowOf(from);
  if (dow === 6) from = addDays(from, 2); else if (dow === 0) from = addDays(from, 1);
  const fri = addDays(from, 5 - dowOf(from));
  if (!week) return [from, fri];
  return [addDays(fri, 3), addDays(fri, 7)];
}
/** Your holdings and your own lists, or the S&P 500 and 400. */
function ewUniverse() {
  if (ew.scope === 'index') return new Set(state.indexLists.flatMap((l) => l.codes));
  return new Set([...holdingCodes(), ...(state.lists?.lists || []).flatMap((l) => l.codes)].filter((c) => c.endsWith('.US')));
}
const ewEps = new Map(); // code -> the last 4 quarters [{ period, actual, estimate, surprisePercent }] (Finnhub)
let ewBusy = false;
/** The last four quarters' beats and misses for the reports shown (a few at a time; kept for a day). */
async function loadEwHistory(codes) {
  const prov = state.provider;
  if (ewBusy || prov?.kind !== 'eodhd') return;
  const todo = codes.filter((c) => !ewEps.has(c)).slice(0, 40);
  if (!todo.length) return;
  ewBusy = true;
  try {
    for (let k = 0; k < todo.length; k += 3) {
      await Promise.all(todo.slice(k, k + 3).map(async (code) => {
        const kept = store.get('epsq.' + ticker(code), null);
        if (kept && Date.now() - kept.at < 86400e3) { ewEps.set(code, kept.q); return; }
        try {
          const r = await prov.finnhub('/eps', { symbol: ticker(code) });
          const q = (Array.isArray(r) ? r : []).slice(0, 4).map((x) => ({ period: x.period, actual: x.actual, estimate: x.estimate, surprisePercent: x.surprisePercent }));
          ewEps.set(code, q);
          store.set('epsq.' + ticker(code), { at: Date.now(), q });
        } catch { ewEps.set(code, []); }
      }));
      if ($('#earnDlg').open) renderEarnWeek(false);
    }
  } finally {
    ewBusy = false;
  }
}
function renderEarnWeek(fetch = true) {
  const box = $('#earnBody');
  for (const b of $$('#earnDlg [data-ew]')) b.setAttribute('aria-pressed', String(Number(b.dataset.ew) === ew.week));
  for (const b of $$('#earnDlg [data-es]')) b.setAttribute('aria-pressed', String(b.dataset.es === ew.scope));
  if (!state.earningsReady) { box.innerHTML = '<div class="heat-empty">Loading the earnings calendar…</div>'; return; }
  const [from, to] = ewRange(ew.week);
  const uni = ewUniverse();
  const rows = [...state.earnings.entries()].filter(([code, e]) => uni.has(code) && e.date >= from && e.date <= to)
    .map(([code, e]) => {
      const hs = holdingsOf(state.book, code);
      const q = state.quotes.get(code);
      let sh = 0; let cost = 0; let costed = 0;
      for (const { lot } of hs) { sh += lot.shares; if (lot.avg) { cost += lot.avg * lot.shares; costed += lot.shares; } }
      const price = q?.price ?? sparks.get(code)?.closes?.at(-1);
      return { code, e, held: hs.length > 0, sh, value: Number.isFinite(price) ? sh * price : null,
        gain: costed && Number.isFinite(price) ? (price / (cost / costed) - 1) * 100 : null, rs: rsRating(code)?.rating ?? null,
        books: hs.map((h) => h.book.label) };
    });
  const order = { bmo: 0, dmh: 1, amc: 2, '': 3 };
  rows.sort((a, b) => a.e.date.localeCompare(b.e.date) || (order[a.e.hour] ?? 3) - (order[b.e.hour] ?? 3) || b.held - a.held || (b.rs ?? 0) - (a.rs ?? 0));
  const fmtDay = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric' });
  const label = `${fmtDay.format(new Date(from + 'T12:00:00Z')).replace(/^\w+, /, '')} – ${fmtDay.format(new Date(to + 'T12:00:00Z')).replace(/^\w+, /, '')}`;
  const held = rows.filter((r) => r.held);
  let h = `<div class="ew-sum"><b>${rows.length} report${rows.length === 1 ? '' : 's'}</b> ${esc(label)}${held.length ? ` · <span class="own">${held.length} you hold</span>` : ''}${ew.scope === 'mine' ? ' · your holdings and lists' : ' · the S&amp;P 500 and 400'}</div>`;
  if (!rows.length) h += `<div class="heat-empty">No reports ${ew.week ? 'next week' : 'this week'} ${ew.scope === 'mine' ? 'among your holdings and lists' : 'in the S&amp;P 500 and 400'}.</div>`;
  const money = (v) => `$${v >= 1e5 ? `${(v / 1e3).toFixed(0)}k` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}k` : v.toFixed(0)}`;
  let day = '';
  let part = '';
  for (const r of rows) {
    if (r.e.date !== day) {
      day = r.e.date;
      part = null;
      const n = rows.filter((x) => x.e.date === day).length;
      h += `<div class="ew-day"><b>${esc(fmtDay.format(new Date(day + 'T12:00:00Z')))}</b><span>${n}</span></div>`;
    }
    if (r.e.hour !== part) {
      part = r.e.hour;
      h += `<div class="ew-part">${esc({ bmo: 'Before the open', amc: 'After the close', dmh: 'During the day' }[part] || 'Time not given')}</div>`;
    }
    const hist = ewEps.get(r.code);
    const dots = hist == null ? '<span class="ew-dots loading"></span>'
      : hist.length ? `<span class="ew-dots" title="${esc(hist.map((q) => `${q.period}: ${q.actual ?? '—'} vs ${q.estimate ?? '—'}${q.surprisePercent != null ? ` (${q.surprisePercent > 0 ? '+' : ''}${(+q.surprisePercent).toFixed(1)}%)` : ''}`).join('\n'))}">${[...hist].reverse().map((q) => `<i class="${q.surprisePercent > 0 ? 'up' : q.surprisePercent < 0 ? 'down' : ''}"></i>`).join('')}<small>${hist.filter((q) => q.surprisePercent > 0).length} of ${hist.length} beat</small></span>`
        : '<span class="ew-dots"><small>no history</small></span>';
    const est = r.e.epsEstimate != null ? `EPS est ${(+r.e.epsEstimate).toFixed(2)}` : '';
    h += `<button class="ew-row${r.held ? ' held' : ''}" data-code="${esc(r.code)}">
      <span class="ew-t"><b>${esc(ticker(r.code))}</b><small>${esc(metaOf(r.code).name || state.indexMeta[r.code]?.name || '')}</small></span>
      <span class="ew-pos">${r.held ? `<b>${r.value != null ? money(r.value) : `${+r.sh.toFixed(2)} sh`}</b>${r.gain != null ? `<small class="${dirClass(r.gain)}">${fmtPct(r.gain)}</small>` : ''}` : ''}</span>
      <span class="ew-rs">${r.rs != null ? `RS <b class="${r.rs >= 80 ? 'up' : r.rs < 40 ? 'down' : ''}">${r.rs}</b>` : ''}</span>
      ${dots}
      <span class="ew-est">${esc(est)}</span></button>`;
  }
  h += '<p class="heat-note">Dates and estimates from Finnhub’s calendar; beats and misses are the last four quarters’ EPS against the estimate. Companies sometimes move their dates.</p>';
  box.innerHTML = h;
  if (fetch) loadEwHistory(rows.map((r) => r.code));
}
function openEarnWeek() {
  const d = $('#earnDlg');
  if (!d.open) d.showModal();
  renderEarnWeek();
  loadEarnings();
}
function bindEarnWeek() {
  $('#earnBtn').addEventListener('click', openEarnWeek);
  $('#earnClose').addEventListener('click', () => $('#earnDlg').close());
  $('#earnDlg').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) { e.currentTarget.close(); return; }
    const w = e.target.closest('[data-ew]');
    const s = e.target.closest('[data-es]');
    if (w || s) {
      if (w) ew.week = Number(w.dataset.ew); else ew.scope = s.dataset.es;
      store.set('earnWeek', ew);
      renderEarnWeek();
      return;
    }
    const row = e.target.closest('[data-code]');
    if (row) {
      $('#earnDlg').close();
      selectSymbol(row.dataset.code);
      document.dispatchEvent(new CustomEvent('chartdesk:open'));
    }
  });
  document.addEventListener('chartdesk:earnings', openEarnWeek);
}

// ---------------------------------------------------------------- sector heatmap (S&P 500 and 400)
const heat = { color: 'chg', universe: 'sp500', view: 'map' };
Object.assign(heat, store.get('heat', {}));
/** Squarified treemap: items [{ w }] into the rectangle, returning [{ item, x, y, w, h }]. */
function squarify(items, x, y, w, h) {
  const out = [];
  const total = items.reduce((a, it) => a + it.w, 0);
  if (!total || w <= 0 || h <= 0) return out;
  const scale = (w * h) / total;
  const rest = items.map((it) => ({ it, a: it.w * scale })).sort((p, q) => q.a - p.a);
  let rx = x; let ry = y; let rw = w; let rh = h;
  const worst = (row, side) => {
    const s = row.reduce((a, r) => a + r.a, 0);
    let mx = 0;
    for (const r of row) mx = Math.max(mx, Math.max((side * side * r.a) / (s * s), (s * s) / (side * side * r.a)));
    return mx;
  };
  while (rest.length) {
    const side = Math.min(rw, rh);
    const row = [rest.shift()];
    while (rest.length && worst([...row, rest[0]], side) <= worst(row, side)) row.push(rest.shift());
    const s = row.reduce((a, r) => a + r.a, 0);
    if (rw >= rh) {
      const cw = s / rh; let cy = ry;
      for (const r of row) { const ch = r.a / cw; out.push({ item: r.it, x: rx, y: cy, w: cw, h: ch }); cy += ch; }
      rx += cw; rw -= cw;
    } else {
      const ch = s / rw; let cx = rx;
      for (const r of row) { const cw = r.a / ch; out.push({ item: r.it, x: cx, y: ry, w: cw, h: ch }); cx += cw; }
      ry += ch; rh -= ch;
    }
  }
  return out;
}
const mixHex = (a, b, t) => {
  const p = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [p(a), p(b)];
  return `rgb(${x.map((v, i) => Math.round(v + (y[i] - v) * t)).join(',')})`;
};
const HEAT_UP = '#089981';
const HEAT_DOWN = '#f23645';
const HEAT_MID = '#4a515c';
function heatColor(v) {
  if (v == null || !Number.isFinite(v)) return '#5a616b';
  if (heat.color === 'rs') return v >= 50 ? mixHex(HEAT_MID, HEAT_UP, Math.min(1, (v - 50) / 45)) : mixHex(HEAT_MID, HEAT_DOWN, Math.min(1, (50 - v) / 45));
  const t = Math.min(1, Math.abs(v) / 3);
  return mixHex(HEAT_MID, v >= 0 ? HEAT_UP : HEAT_DOWN, t);
}
/** A member's day change: today's quote while the market is open, otherwise the relay's last session. */
function dayChange(code) {
  const q = state.quotes.get(code);
  if (q && Number.isFinite(q.changeP) && q.time && etDay(q.time) === etDay(Date.now() / 1000)) return q.changeP;
  return rsScores?.stats?.[ticker(code)]?.[8] ?? (q && Number.isFinite(q.changeP) ? q.changeP : null);
}
function renderHeat() {
  const box = $('#heat');
  if (!box || !$('#heatDlg').open) return;
  for (const b of $$('#heatDlg [data-hc]')) b.setAttribute('aria-pressed', String(b.dataset.hc === heat.color));
  for (const b of $$('#heatDlg [data-hu]')) b.setAttribute('aria-pressed', String(b.dataset.hu === heat.universe));
  for (const b of $$('#heatDlg [data-hv]')) b.setAttribute('aria-pressed', String(b.dataset.hv === heat.view));
  $('#heatDlg').classList.toggle('groups', heat.view === 'groups');
  if (heat.view === 'groups') { renderGroups(box); return; }
  const lists = state.indexLists.filter((l) => heat.universe === 'both' || l.id === 'index:' + heat.universe);
  const codes = [...new Set(lists.flatMap((l) => l.codes))];
  if (!codes.length || !rsScores?.stats) { box.innerHTML = '<div class="heat-empty">Loading the index members and their figures…</div>'; return; }
  const W = box.clientWidth;
  const Hh = box.clientHeight;
  const bySector = new Map();
  const capOf = (c) => rsScores.stats[ticker(c)]?.[9] || 0;
  const caps = codes.map(capOf).filter((v) => v > 0).sort((a, b) => a - b);
  const median = caps[caps.length >> 1] || 1;
  for (const c of codes) {
    const s = sectorOf[c] || 'Other';
    if (!bySector.has(s)) bySector.set(s, []);
    const v = heat.color === 'rs' ? rsRating(c, null)?.rating ?? null : dayChange(c);
    bySector.get(s).push({ code: c, w: capOf(c) || median * 0.3, v });
  }
  const sectors = [...bySector.entries()].map(([name, items]) => {
    const w = items.reduce((a, it) => a + it.w, 0);
    const vals = items.filter((it) => it.v != null);
    const avg = vals.length ? vals.reduce((a, it) => a + it.v * it.w, 0) / vals.reduce((a, it) => a + it.w, 0) : null;
    return { name, items, w, avg };
  });
  const fmtV = (v) => (v == null ? '—' : heat.color === 'rs' ? String(Math.round(v)) : fmtPct(v));
  let html = '';
  for (const s of squarify(sectors, 0, 0, W, Hh)) {
    const sec = s.item;
    const head = s.h > 40 && s.w > 70 ? 18 : 0;
    html += `<div class="heat-sec" style="left:${s.x}px;top:${s.y}px;width:${s.w}px;height:${s.h}px">`;
    if (head) html += `<button class="heat-sh" data-sector="${esc(sec.name)}" title="Show ${esc(sec.name)} in the scanner">${esc(sec.name)} <b>${fmtV(sec.avg)}</b></button>`;
    for (const t of squarify(sec.items, 0, head, s.w, s.h - head)) {
      const it = t.item;
      const tk = ticker(it.code);
      const big = t.w > 34 && t.h > 20;
      const fs = Math.max(9, Math.min(22, Math.sqrt(t.w * t.h) / 4.2));
      const name = metaOf(it.code).name || tk;
      const capM = capOf(it.code);
      const cap = capM ? (capM >= 1e6 ? `$${(capM / 1e6).toFixed(2)}T` : capM >= 1e3 ? `$${(capM / 1e3).toFixed(1)}B` : `$${capM}M`) : '';
      html += `<button class="heat-t" data-code="${esc(it.code)}" style="left:${t.x}px;top:${t.y}px;width:${t.w}px;height:${t.h}px;background:${heatColor(it.v)};font-size:${fs.toFixed(1)}px" title="${esc(`${tk} · ${name} · ${heat.color === 'rs' ? 'RS ' : ''}${fmtV(it.v)}${cap ? ' · ' + cap : ''}`)}">${big ? `<b>${esc(tk)}</b>${t.h > fs * 2.6 ? `<span>${fmtV(it.v)}</span>` : ''}` : ''}</button>`;
    }
    html += '</div>';
  }
  box.innerHTML = html;
  const asOf = rsScores?.asOf ? fmtDate(rsScores.asOf) : '';
  $('#heatNote').textContent = heat.color === 'rs'
    ? `RS Rating, 1 to 99 (green leads, red lags), as of the close ${asOf}. Tiles sized by market value.`
    : `${marketStatus('us').open ? 'Today’s change where a quote is fresh, otherwise the last session' : `Change in the last session (${asOf})`}. Tiles sized by market value; colour runs to ±3%.`;
}
/** The groups ranked: rank, group, sector, stocks, average RS, the day's change, the three strongest members. */
function renderGroups(box) {
  const list = groupRanks();
  if (!list.length) {
    const why = !rsScores?.scores || !state.indexLists.length ? 'Loading the groups…'
      : !Object.keys(groupOf).length ? 'The industry of each member hasn’t arrived yet. It comes with the S&amp;P member lists; they are read again now.' : 'No group has RS scores yet.';
    box.innerHTML = `<div class="heat-empty">${why}</div>`;
    if (!Object.keys(groupOf).length && rsScores?.scores && !renderGroups.retried) { renderGroups.retried = true; for (const w of ['sp500', 'sp400']) store.set('index.' + w, null); loadIndexes(); }
    return;
  }
  box.innerHTML = `<div class="grp-scroll"><table class="grp-table"><thead><tr><th>#</th><th>Group</th><th>Stocks</th><th title="The members' average RS score, as a 1-99 rank among the groups">Group RS</th><th>Day</th><th>Strongest</th></tr></thead><tbody>
    ${list.map((g) => {
      const top = [...g.codes].sort((a, b) => (rsScores.scores[ticker(b)] ?? 0) - (rsScores.scores[ticker(a)] ?? 0)).slice(0, 3);
      const cls = g.pct >= 80 ? 'up' : g.pct < 40 ? 'down' : '';
      return `<tr data-group="${esc(g.name)}"><td class="grp-n">${g.rank}</td><td><b>${esc(g.name)}</b><small>${esc(g.sector)}</small></td><td class="num">${g.codes.length}</td>
        <td><span class="wl-rs ${cls}">${g.pct}</span></td><td class="num ${dirClass(g.day)}">${g.day == null ? '—' : fmtPct(g.day)}</td>
        <td class="grp-top">${top.map((c) => `<span>${esc(ticker(c))}<i>${rsRating(c, null)?.rating ?? ''}</i></span>`).join('')}</td></tr>`;
    }).join('')}
  </tbody></table></div>`;
  $('#heatNote').textContent = `${list.length} industry groups (GICS sub-industries) of the S&P 500 and 400, ranked by their members' average RS score, as of ${rsScores?.asOf ? fmtDate(rsScores.asOf) : ''}. Click a group for its stocks.`;
}

function openHeat() {
  const d = $('#heatDlg');
  if (!d.open) d.showModal();
  requestAnimationFrame(renderHeat);
  if (!rsScores?.stats) loadRsScores().then(renderHeat);
}
function bindHeat() {
  $('#heatBtn').addEventListener('click', openHeat);
  $('#cmdBtn').addEventListener('click', () => openPalette());
  $('#details').addEventListener('click', (e) => { const g = e.target.closest('[data-group]'); if (g) openGroup(g.dataset.group); });
  $('#heatClose').addEventListener('click', () => $('#heatDlg').close());
  $('#heatDlg').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) { e.currentTarget.close(); return; }
    const hc = e.target.closest('[data-hc]');
    const hu = e.target.closest('[data-hu]');
    const hv = e.target.closest('[data-hv]');
    const grp = e.target.closest('tr[data-group]');
    if (grp) { $('#heatDlg').close(); openGroup(grp.dataset.group); return; }
    if (hc || hu || hv) {
      if (hc) heat.color = hc.dataset.hc; else if (hu) heat.universe = hu.dataset.hu; else heat.view = hv.dataset.hv;
      store.set('heat', heat);
      renderHeat();
      return;
    }
    const tile = e.target.closest('[data-code]');
    if (tile) {
      $('#heatDlg').close();
      selectSymbol(tile.dataset.code);
      document.dispatchEvent(new CustomEvent('chartdesk:open'));
      return;
    }
    const sec = e.target.closest('[data-sector]');
    if (sec) {
      // the sector in the scanner: its index list, filtered to it
      $('#heatDlg').close();
      state.lists.active = heat.universe === 'sp400' ? 'index:sp400' : 'index:sp500';
      saveLists();
      state.scan.sector = sec.dataset.sector;
      store.set('scan', state.scan);
      $('#wlRows').scrollTop = 0;
      renderWatchlist();
      pollQuotes();
      document.dispatchEvent(new CustomEvent('chartdesk:list'));
    }
  });
  window.addEventListener('resize', () => { if ($('#heatDlg').open) renderHeat(); });
}

// ---------------------------------------------------------------- stock splits for the books
/**
 * Splits found in a stock's daily history: where the adjusted close's ratio to the raw close jumps (dividends move
 * it by a few percent at most), e.g. SNDK on 2026-11-20 going from 1/8 to 1 is an 8-for-1 split. [{ date, ratio }]
 */
function splitsFromRows(rows) {
  const out = [];
  for (let i = 1; i < (rows?.length || 0); i++) {
    const a = rows[i - 1].adj / rows[i - 1].close;
    const b = rows[i].adj / rows[i].close;
    if (!(a > 0) || !(b > 0)) continue;
    let r = b / a;
    if (r < 1.2 && r > 1 / 1.2) continue;
    // to the nearest simple ratio: 8, 1.5, 0.1 ...
    const snap = r >= 1 ? Math.round(r * 2) / 2 : 1 / (Math.round((1 / r) * 2) / 2);
    if (Math.abs(snap / r - 1) < 0.03) r = snap;
    out.push({ date: new Date(rows[i].time * 1000).toISOString().slice(0, 10), ratio: +r.toFixed(4) });
  }
  return out;
}
const bookSplits = store.get('bookSplits', {}); // ticker -> splits since the books began (kept between visits)
/** Record a held or traded stock's splits; when they're new, read the books again in today's shares. */
function noteSplits(code, rows, { quiet = false } = {}) {
  const t = tickerOf(code);
  if (!t || !state.bookData) return;
  const traded = (state.book?.books || []).some((b) => b.holdings[t] || b.fills[t]);
  if (!traded) return;
  const found = JSON.stringify(splitsFromRows(rows));
  if (found === JSON.stringify(bookSplits[t] || [])) return;
  bookSplits[t] = JSON.parse(found);
  store.set('bookSplits', bookSplits);
  state.book = parseBooks({ ...state.bookData, splits: bookSplits });
  if (quiet) return;
  renderDetails();
  renderBookOverlay();
  updateLegend(null);
}

// ---------------------------------------------------------------- pre-market and after-hours
/** The time in New York: weekday, minutes after midnight, and the date. */
const nyFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' });
function etParts(ms) {
  const p = {};
  for (const x of nyFmt.formatToParts(new Date(ms))) p[x.type] = x.value;
  return { day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday), mins: +p.hour * 60 + +p.minute, date: `${p.year}-${p.month}-${p.day}` };
}
/**
 * The overnight session (Nasdaq and NYSE Arca, 8 pm to 4 am ET, Sunday to Thursday nights, none before a holiday): the
 * trading day it belongs to ('YYYY-MM-DD'), or null outside it.
 */
function nightOf(ms = Date.now()) {
  const e = etParts(ms);
  if (e.mins >= 1200) {
    const next = new Date(Date.parse(`${e.date}T12:00:00Z`) + 86400e3).toISOString().slice(0, 10);
    return isUsTradingDay(next) ? next : null;
  }
  return e.mins < 240 && isUsTradingDay(e.date) ? e.date : null;
}
/**
 * 'pre' 4:00-9:30 ET, 'regular' 9:30-16:00, 'post' 16:00-20:00, 'night' 20:00-4:00 before a trading day, otherwise
 * 'closed' (Friday night, weekends and holidays).
 */
function extSession(ms = Date.now()) {
  if (nightOf(ms)) return 'night';
  const e = etParts(ms);
  if (e.day === 0 || e.day === 6 || !isUsTradingDay(e.date)) return 'closed';
  const close = isEarlyClose(e.date) ? 780 : 960; // 1 pm on early-close days
  if (e.mins >= 240 && e.mins < 570) return 'pre';
  if (e.mins >= 570 && e.mins < close) return 'regular';
  if (e.mins >= close && e.mins < 1200) return 'post';
  return 'closed';
}
const extListName = () => { const s = extSession(); return s === 'night' ? 'Overnight movers' : ['pre', 'regular'].includes(s) ? 'Pre-market movers' : 'After-hours movers'; };
const EXT_SESSIONS = ['pre', 'post', 'night'];
const EXT_NAME = { pre: 'Pre-market', post: 'After hours', night: 'Overnight' };
const extIcon = (kind, size = 11) => icon(kind === 'pre' ? 'sun' : kind === 'night' ? 'night' : 'moon', size);
const ext = new Map(); // ticker -> { kind: 'pre' | 'post' | 'night', price, pct, time (ms), base, vol, date (the trading day) }
let extPre = store.get('extPre', null); // { date, items }: this morning's pre-market, kept through the regular session
let extTimer = null;
function extEntry(t, q) {
  if (!q?.p || !q?.base) return null;
  const at = q.t || Date.now();
  const e = etParts(at);
  const night = nightOf(at);
  const kind = night ? 'night' : e.mins < 570 ? 'pre' : e.mins >= (isEarlyClose(e.date) ? 780 : 960) ? 'post' : null;
  if (!kind) return null;
  const date = night || e.date;
  // the regular close it moved from: that session's close (after hours) or the last close before it (pre-market),
  // from the regular quote when it's from the right day; otherwise EODHD's previous close
  let base = q.base;
  const rq = state.quotes.get(codeOf(t));
  if (rq && Number.isFinite(rq.price) && rq.time) {
    const qd = etParts(rq.time * 1000).date;
    if ((kind === 'post' && qd === date) || (kind !== 'post' && qd < date)) base = rq.price;
  }
  return { kind, price: q.p, pct: (q.p / base - 1) * 100, time: at, base, vol: q.v || 0, date };
}
/** Keep an extended-hours price unless it's older than the one held (a live or Alpaca trade beats a delayed quote). */
function extKeep(t, e) {
  const held = ext.get(t);
  if (e && !(held && held.time > e.time)) ext.set(t, e);
}
/** What to show now: pre-market moves before the open and (frozen) during the session; after-hours after the close. */
function extShown(code) {
  const t = tickerOf(code);
  if (!t) return null;
  const s = extSession();
  const today = etParts(Date.now()).date;
  if (s === 'pre' || s === 'regular') {
    const e = ext.get(t);
    if (e?.kind === 'pre' && e.date === today) return e;
    if (s === 'pre' && e?.kind === 'night' && e.date === today) return e; // the night's last trade, until pre-market trades
    return extPre?.date === today ? extPre.items[t] || null : null;
  }
  const e = ext.get(t);
  if (s === 'night') {
    if (e?.kind === 'night' && e.date === nightOf()) return e;
    return e?.kind === 'post' && Date.now() - e.time < 12 * 3600e3 ? e : null; // before the night's first trade: this evening's after hours
  }
  if (e?.kind !== 'post') return null;
  return s === 'post' && e.date !== today ? null : e; // this evening's after hours, not yesterday's
}
/** Every two minutes before the open and after the close (once an hour at night): your holdings, the list, the chart. */
async function loadExt() {
  clearTimeout(extTimer);
  if (away()) { missed.add(loadExt); return; }
  const prov = state.provider;
  if (prov?.kind !== 'eodhd') return;
  const s = extSession();
  const holdings = (state.book?.books || []).flatMap((b) => Object.keys(b.holdings));
  const rows = (isBig() ? state.visibleCodes : activeList().codes).map(tickerOf).filter(Boolean);
  const want = [...new Set([...holdings, ...rows, tickerOf(state.code)].filter(Boolean))];
  const needPre = s === 'regular' && extPre?.date !== etParts(Date.now()).date;
  if (want.length && (s !== 'regular' || needPre)) {
    const job = busyStart('list', 'ext', 'Updating extended-hours prices\u2026', { retry: loadExt });
    let jobErr = null;
    for (let i = 0; i < want.length; i += 50) {
      try {
        const r = await prov.get('/ext', { s: want.slice(i, i + 50).join(','), _why: 'ext' });
        if (prov !== state.provider) { job.end(); return; }
        for (const [t, q] of Object.entries(r)) extKeep(t, extEntry(t, q));
      } catch (err) { jobErr = activeList().ext ? err : null; break; }
    }
    job.end(jobErr);
    // keep this morning's pre-market moves for the rest of the day
    const today = etParts(Date.now()).date;
    const pre = Object.fromEntries([...ext.entries()].filter(([, e]) => e.kind === 'pre' && e.date === today));
    if (Object.keys(pre).length) { extPre = { date: today, items: { ...(extPre?.date === today ? extPre.items : {}), ...pre } }; store.set('extPre', extPre); }
    renderExtAll();
  }
  // pre-market and after hours: every 2 minutes while the window is open (live trades, where Finnhub streams them, in between)
  let wait = s === 'pre' || s === 'post' ? 2 * 60e3 : s === 'regular' ? 15 * 60e3 : 60 * 60e3;
  // ... and at once when a window opens or closes (pre-market at 4 am ET, not up to an hour later)
  for (let k = 1; k * 60e3 < wait; k++) if (extSession(Date.now() + k * 60e3) !== s) { wait = k * 60e3 + 15e3; break; }
  extTimer = setTimeout(loadExt, wait);
}
/** A live trade outside the regular session (Finnhub, for streamed symbols): the extended-hours price, at once. */
let extFlush = null;
function extTrade(code, price, t, s = extSession()) {
  const tk = tickerOf(code);
  if (!tk || !EXT_SESSIONS.includes(s)) return;
  const date = s === 'night' ? nightOf(t * 1000) : etParts(t * 1000).date;
  if (!date) return;
  const held = ext.get(tk);
  const old = held?.kind === s && held.date === date ? held : null; // this window's (not the morning's for after hours)
  const base = old?.base ?? state.quotes.get(code)?.price; // the last regular close, before the open and after the close
  if (!(base > 0)) return;
  ext.set(tk, { kind: s, price, pct: (price / base - 1) * 100, time: t * 1000, base, vol: (old?.vol || 0), date });
  if (!extFlush) extFlush = setTimeout(() => { extFlush = null; renderExtAll(); }, 1000);
}
function renderExtAll() {
  renderWatchlist();
  renderExtLegend();
  renderExtLine();
  if (state.code) renderDetails();
}
const extLabel = (e) => (e.kind === 'pre' ? 'Pre' : e.kind === 'night' ? 'Night' : 'AH');
const extTime = (e) => fmtWhen(e.time / 1000).split(', ')[1];
function extBadge(code) {
  if (extSession() === 'regular') return '';
  const e = extShown(code);
  if (!e) return '';
  return `<span class="wl-ext ${e.pct >= 0 ? 'up' : 'down'}" title="${EXT_NAME[e.kind]} ${fmtNum(e.price, precisionOf(code, e.price))} (${fmtPct(e.pct)} from the regular close), ${esc(extTime(e))}">${extLabel(e)} ${fmtPct(e.pct)}</span>`;
}
function extCells(code, q, p) {
  const e = extShown(code);
  return `<span class="num ex-p">${e ? fmtNum(e.price, precisionOf(code, e.price)) : '—'}</span>
      <span class="num ex-c ${e ? dirClass(e.pct) : ''}" title="${e ? esc(`${EXT_NAME[e.kind]}, ${extTime(e)}${e.vol ? ` · ${fmtVol(e.vol)} shares` : ''}`) : 'No extended-hours trade yet'}"><b>${e ? fmtPct(e.pct) : ''}</b></span>
      <span class="num ex-d ${dirClass(q?.change)}">${q ? fmtPct(q.changeP) : ''}</span>`;
}
/**
 * A list row's change in pre-market and after hours: one pill in two parts, the session's change and, in purple with
 * the sun or moon, the extended-hours move from the close (the price and time in its tooltip).
 */
function extPill(code, q, p) {
  const day = `<span class="xp-d ${dirClass(q?.change)}" title="${q && Number.isFinite(q.change) ? esc(`The session: ${fmtSigned(q.change, p)}`) : ''}">${q ? fmtPct(q.changeP) : '<span class="sk sk-chg"></span>'}</span>`;
  const e = code.endsWith('.US') ? extShown(code) : null;
  const s = extSession();
  const xp = e
    ? `<span class="xp-e" title="${esc(`${EXT_NAME[e.kind]} ${fmtNum(e.price, precisionOf(code, e.price))} (${fmtSigned(e.price - e.base, precisionOf(code, e.price))}), ${extTime(e)}${e.vol ? ` · ${fmtVol(e.vol)} shares` : ''}`)}">${extIcon(e.kind)}${fmtPct(e.pct)}</span>`
    : code.endsWith('.US') ? `<span class="xp-e none" title="${s === 'pre' ? 'No pre-market trade yet' : s === 'night' ? 'No overnight trade yet' : 'No after-hours trade yet'}">${extIcon(s)}\u2013</span>` : '';
  return `<span class="num chgp xp">${day}${xp}</span>`;
}
/** The details' pre-market or after-hours line: only outside the regular session (once the market opens, its price is the one that counts). */
function extDetail(code) {
  if (extSession() === 'regular') return '';
  const e = extShown(code);
  if (!e) return '';
  return `<div class="dt-ext"><span>${EXT_NAME[e.kind]}</span><b>${fmtNum(e.price, precisionOf(code, e.price))}</b><span class="${dirClass(e.pct)}">${fmtSigned(e.price - e.base, precisionOf(code, e.price))} ${fmtPct(e.pct)}</span><small>${esc(extTime(e))}${e.vol ? ` · ${esc(fmtVol(e.vol))} sh` : ''}</small></div>`;
}
function renderExtLegend() {
  const el = $('#lgExt');
  if (!el) return;
  const e = extSession() === 'regular' ? null : extShown(state.code);
  const line = $('#lgExtLine'); // the phone's: its own line under the price, where the title row has no room
  el.hidden = !e;
  line.hidden = !e;
  if (!e) return;
  line.innerHTML = `<span class="k">${EXT_NAME[e.kind]}</span> <span class="v">${fmtNum(e.price, precisionOf(state.code, e.price))}</span> <span class="v ${dirClass(e.pct)}">${fmtPct(e.pct)}</span>`;
  el.className = `pill pill-ext ${e.pct >= 0 ? 'up' : 'down'}`;
  el.textContent = `${e.kind === 'pre' ? 'Pre' : EXT_NAME[e.kind]} ${fmtNum(e.price, precisionOf(state.code, e.price))} ${fmtPct(e.pct)}`;
  el.title = e.kind === 'night'
    ? `Overnight price, ${extTime(e)} (the 8 pm to 4 am ET session, from Alpaca's overnight feed)`
    : `${e.kind === 'pre' ? 'Pre-market' : 'After-hours'} price, ${extTime(e)} (EODHD's delayed quote, or a live trade where Finnhub streams it)`;
}
let extPriceLine = null;
function renderExtLine() {
  if (!candles) return;
  if (extPriceLine) { candles.removePriceLine(extPriceLine); extPriceLine = null; }
  const e = extSession() === 'regular' ? null : extShown(state.code);
  if (!e) return;
  extPriceLine = candles.createPriceLine({ price: e.price, color: '#7c4dff', lineWidth: 1, lineStyle: LC.LineStyle.Dashed, axisLabelVisible: true, axisLabelColor: '#7c4dff', axisLabelTextColor: '#ffffff' });
}

/** One symbol's extended-hours price (a chart opened that isn't in the lists already fetched). */
async function loadExtOne(code) {
  const t = tickerOf(code);
  if (!t || state.provider?.kind !== 'eodhd') return;
  try {
    const r = await state.provider.get('/ext', { s: t, _why: 'ext' });
    for (const [k, q] of Object.entries(r)) extKeep(k, extEntry(k, q));
    if (code === state.code) { renderExtLegend(); renderExtLine(); renderDetails(); }
  } catch { /* none */ }
}

// ---------------------------------------------------------------- how fresh the prices are
const ago = (ms) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 5 ? 'just now' : s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};
function renderFreshness() {
  const el = $('#wlFresh');
  if (!el) return;
  const live = state.tradeAt && Date.now() - state.tradeAt < 120e3;
  const at = Math.max(state.quoteAt || 0, live ? state.tradeAt : 0);
  const fl = busyFoot('list');
  el.classList.toggle('busy', !!fl);
  if (fl) { if (el.dataset.f !== fl) { el.innerHTML = fl; el.dataset.f = fl; } } // the same words: leave them (the spinner keeps turning)
  else {
    delete el.dataset.f;
    el.textContent = !state.provider || state.provider.kind !== 'eodhd' ? '' : live ? `Live · last trade ${ago(state.tradeAt)}` : at ? `Prices updated ${ago(at)}` : 'Loading prices…';
  }
  const t = $('#todayFresh');
  if (t) {
    const ft = busyFoot('today');
    t.classList.toggle('busy', !!ft);
    if (ft) { if (t.dataset.f !== ft) { t.innerHTML = ft; t.dataset.f = ft; } } else { delete t.dataset.f; t.textContent = todayAt ? `Updated ${ago(todayAt)}` : ''; }
  }
}
setInterval(() => { if (document.visibilityState === 'visible') renderFreshness(); }, 5000);

// ---------------------------------------------------------------- pull to refresh (the phone's lists and Today)
/** Pull a scrolled-to-the-top list down past 70 px and let go: `refresh()` runs, with a small indicator meanwhile. */
function pullToRefresh(el, refresh, view) {
  if (!el) return;
  const tip = document.createElement('div');
  tip.className = 'ptr';
  tip.innerHTML = '<i></i><span>Pull to refresh</span>';
  el.prepend(tip);
  let y0 = null;
  let dy = 0;
  let busy = false;
  el.addEventListener('touchstart', (e) => { y0 = el.scrollTop <= 0 && !busy && e.touches.length === 1 ? e.touches[0].clientY : null; dy = 0; }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (y0 == null) return;
    dy = Math.max(0, e.touches[0].clientY - y0);
    if (dy <= 0) return;
    const h = Math.min(70, dy * 0.5);
    tip.style.height = `${h}px`;
    tip.classList.toggle('ready', dy > 120);
    tip.querySelector('span').textContent = dy > 120 ? 'Release to refresh' : 'Pull to refresh';
  }, { passive: true });
  el.addEventListener('touchend', async () => {
    if (y0 == null) return;
    y0 = null;
    if (dy > 120 && !busy) {
      busy = true;
      tip.style.height = '0px';
      tip.classList.remove('ready');
      const job = busyStart(view, 'pull', 'Refreshing\u2026', { now: true });
      try { await refresh(); } catch { /* the next refresh */ }
      job.end();
      busy = false;
      renderFreshness();
    }
    tip.style.height = '0px';
  });
}

// ---------------------------------------------------------------- command palette (Cmd/Ctrl+K)
let cmdItems = [];
let cmdIdx = 0;
let cmdTimer = null;
let cmdSyms = [];
/** Everything the palette can do, as [{ group, label, hint, run }]. */
function paletteCommands() {
  const out = [];
  const add = (group, label, run, hint = '') => out.push({ group, label, run, hint });
  const toggle = (key, label, after) => add('Show', `${settings[key] !== false ? 'Hide' : 'Show'} ${label}`, () => { settings[key] = settings[key] === false; saveSettings(); after(); });
  for (const [tf, name] of [['D', 'Daily'], ['W', 'Weekly'], ['M', 'Monthly']]) add('Timeframe', `${name} chart`, () => setTf(tf), tf);
  for (const r of RANGES) add('Range', `Show ${r.id}`, () => setRange(r.id));
  const lists = [...state.lists.lists, ...state.bookLists, ...state.indexLists, ...state.nextLists];
  for (const l of lists) add('List', `Open list: ${l.name}`, () => { if (state.lists.active !== l.id) $('#wlRows').scrollTop = 0; state.lists.active = l.id; saveLists(); if (l.ext) state.sort = { key: 'extc', dir: -1 }; renderWatchlist(); pollQuotes({ now: true }); document.dispatchEvent(new CustomEvent('chartdesk:list')); }, `${l.codes.length}`);
  if (state.book) add('Open', 'Today', () => { if (isPhone()) document.querySelector('.m-tabbar [data-tab="today"]')?.click(); else $('#todayBtn').click(); });
  if (state.indexLists.length) add('Open', 'Sector heatmap', () => openHeat());
  if (state.indexLists.length) add('Open', 'Industry groups ranked by RS', () => { heat.view = 'groups'; openHeat(); });
  if (state.provider?.kind === 'eodhd') add('Open', 'Earnings this week and next', () => openEarnWeek());
  if (state.book) add('Open', 'Portfolio analytics', () => openPortfolio());
  add('Open', 'Settings', () => openSettings());
  add('Chart', 'Reset the chart', () => resetChart(), 'Alt R');
  add('Chart', `${settings.compare ? 'Stop comparing with' : 'Compare with'} ${ticker(benchCode())}`, () => $('#cmpBtn').click());
  add('Chart', 'Draw a line at a price', () => drawings.setMode('hline'), 'Alt H');
  add('Chart', 'Measure', () => drawings.setMode('measure'), 'Alt M');
  toggle('rs', 'the RS pane', () => setBars(state.bars, { keepRange: true }));
  toggle('volLabels', 'volume labels', () => setBars(state.bars, { keepRange: true }));
  toggle('breakouts', 'breakout markers', () => setBars(state.bars, { keepRange: true }));
  if (!isPhone()) add('List', `${isDense() ? 'Comfortable' : 'Compact'} rows for ${activeList().name}`, () => toggleDensity());
  if (drawings.count()) add('Chart', `${drawings.allLocked() ? 'Unlock' : 'Lock'} the lines on this chart`, () => toggleLockAll());
  add('Chart', `${settings.showBases ? 'Hide' : 'Show'} bases and pivots`, () => togglePattern('showBases'));
  add('Chart', `${settings.showTight ? 'Hide' : 'Show'} tightness (inside bars, tight closes, VDU, 3WT)`, () => togglePattern('showTight'));
  toggle('bookLines', 'book lines and fills', () => { renderBookOverlay(); updateLegend(null); });
  for (const [v, name] of [['both', 'both (RS line coloured by Mansfield)'], ['ibd', 'RS line (IBD)'], ['mansfield', 'Mansfield RS']]) {
    add('RS', `RS style: ${name}`, () => { settings.rsMode = v; saveSettings(); setBars(state.bars, { keepRange: true }); });
  }
  for (const [k, name] of [['rs80', 'RS 80+'], ['near', 'Near high'], ['above50', 'Above the 50-day'], ['bo', 'Breakouts']]) {
    add('Filter', `${state.scan[k] ? 'Clear' : 'Filter'}: ${name}`, () => { state.scan[k] = !state.scan[k]; store.set('scan', state.scan); renderWatchlist(); updateLiveCodes(); });
  }
  add('Filter', `Columns: ${state.scan.view === 'scan' ? 'Prices' : 'Scan'}`, () => { state.scan.view = state.scan.view === 'scan' ? 'price' : 'scan'; store.set('scan', state.scan); renderWatchlist(); });
  for (const [v, name] of [['auto', 'match the system'], ['light', 'light'], ['dark', 'dark']]) add('Theme', `Theme: ${name}`, () => { settings.theme = v; saveSettings(); applyThemeSetting(); });
  for (const [v, name] of [['classic', 'Classic'], ['studio', 'Studio'], ['midnight', 'Midnight'], ['paper', 'Paper']]) add('Theme', `Look: ${name}`, () => { settings.look = v; saveSettings(); applyThemeSetting(); });
  for (const v of ['blue', 'violet', 'teal', 'amber', 'rose']) add('Theme', `Accent: ${v}`, () => { settings.accent = v; saveSettings(); applyThemeSetting(); });
  if (state.book) add('Books', 'Sync the books now', () => $('#syncBtn').click());
  return out;
}
/** Every word typed appears in the label (or its group), in order of where the first one starts. */
function matchCommands(q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const all = paletteCommands();
  if (!words.length) return all.filter((c) => ['Open', 'Chart', 'Timeframe'].includes(c.group)).slice(0, 12);
  return all.map((c) => {
    const text = `${c.label} ${c.group}`.toLowerCase();
    if (!words.every((w) => text.includes(w))) return null;
    return { c, at: text.indexOf(words[0]) + (c.label.toLowerCase().startsWith(words[0]) ? -100 : 0) };
  }).filter(Boolean).sort((a, b) => a.at - b.at).slice(0, 12).map((x) => x.c);
}
function openPalette() {
  if (!state.provider) return;
  closeMenu();
  const d = $('#cmdDlg');
  $('#cmdInput').value = '';
  cmdSyms = [];
  if (!d.open) d.showModal();
  $('#cmdInput').focus();
  runPalette();
}
function runPalette() {
  const q = $('#cmdInput').value.trim();
  // symbols: instant matches from your lists, then EODHD's search
  const local = [];
  if (q && /^[a-z0-9.\-^=]{1,12}$/i.test(q)) {
    const up = q.toUpperCase();
    const seen = new Set();
    const lists = [...state.lists.lists, ...state.bookLists, ...state.indexLists];
    for (const l of lists) for (const c of l.codes) if (!seen.has(c) && ticker(c).startsWith(up)) { seen.add(c); local.push(c); }
    local.sort((a, b) => (ticker(a) === up ? -1 : 0) - (ticker(b) === up ? -1 : 0) || ticker(a).length - ticker(b).length);
  }
  const syms = [...new Set([...local.slice(0, 5), ...cmdSyms.filter((c) => !local.includes(c))])].slice(0, 6);
  cmdItems = [
    ...syms.map((code) => ({ group: 'Symbol', label: `${ticker(code)}`, sub: metaOf(code).name || '', code, run: () => selectSymbol(code).then(() => document.dispatchEvent(new CustomEvent('chartdesk:open'))) })),
    ...matchCommands(q),
  ];
  cmdIdx = 0;
  renderPalette();
  clearTimeout(cmdTimer);
  if (q.length >= 1 && state.provider.kind === 'eodhd') {
    cmdTimer = setTimeout(async () => {
      try {
        const hits = rankHits(await state.provider.search(q), q).slice(0, 6);
        if ($('#cmdInput').value.trim() !== q) return;
        for (const h of hits) if (h.name && !state.meta[h.code]) state.meta[h.code] = h;
        cmdSyms = hits.map((h) => h.code);
        const keep = cmdItems[cmdIdx];
        runPalette();
        const i = cmdItems.indexOf(keep);
        if (i > 0) { cmdIdx = i; renderPalette(); }
      } catch { /* commands still work */ }
    }, 220);
  }
}
function renderPalette() {
  const list = $('#cmdList');
  if (!cmdItems.length) { list.innerHTML = '<div class="s-empty">Nothing matches. Try a ticker, a list name, or words like “weekly”, “heatmap”, “dark”.</div>'; return; }
  let last = null;
  list.innerHTML = cmdItems.map((it, i) => {
    const head = it.group !== last ? `<div class="s-sec">${esc(it.group === 'Symbol' ? 'Symbols' : it.group)}</div>` : '';
    last = it.group;
    return `${head}<div class="s-row cmd-row${i === cmdIdx ? ' on' : ''}" data-i="${i}" role="option" aria-selected="${i === cmdIdx}">
      ${it.code ? avatar(it.code) : '<span class="cmd-dot"></span>'}
      <span class="s-id"><span class="s-tk">${esc(it.label)}</span>${it.sub ? `<span class="s-name">${esc(it.sub)}</span>` : ''}</span>
      <span class="s-type">${esc(it.hint || '')}</span><span></span><span></span></div>`;
  }).join('');
}
function choosePalette(i) {
  const it = cmdItems[i];
  if (!it) return;
  $('#cmdDlg').close();
  it.run();
}
function bindPalette() {
  $('#cmdInput').addEventListener('input', () => { cmdSyms = []; runPalette(); });
  $('#cmdInput').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!cmdItems.length) return;
      cmdIdx = (cmdIdx + (e.key === 'ArrowDown' ? 1 : -1) + cmdItems.length) % cmdItems.length;
      renderPalette();
      $('#cmdList .s-row.on')?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choosePalette(cmdIdx);
    }
  });
  $('#cmdList').addEventListener('click', (e) => { const r = e.target.closest('[data-i]'); if (r) choosePalette(Number(r.dataset.i)); });
  $('#cmdList').addEventListener('mousemove', (e) => {
    const r = e.target.closest('[data-i]');
    if (!r || Number(r.dataset.i) === cmdIdx) return;
    cmdIdx = Number(r.dataset.i);
    for (const x of $$('#cmdList .s-row')) x.classList.toggle('on', x === r);
  });
  $('#cmdDlg').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
}

// ---------------------------------------------------------------- industry groups (GICS sub-industries) by RS
const groupOf = {}; // code -> GICS sub-industry (Wikipedia's member tables)
let groupMemo = null;
/** Every group of the S&P 500 and 400, ranked by its members' average RS score: [{ name, sector, codes, avg, rank, pct, day }] */
function groupRanks() {
  if (!rsScores?.scores || !state.indexLists.length) return [];
  const key = `${rsScores.asOf}|${state.indexLists.map((l) => l.codes.length).join(',')}|${Object.keys(groupOf).length}`;
  if (groupMemo?.key === key) return groupMemo.list;
  const by = new Map();
  for (const l of state.indexLists) {
    for (const c of l.codes) {
      const g = groupOf[c];
      if (!g) continue;
      if (!by.has(g)) by.set(g, { name: g, sector: sectorOf[c] || '', codes: new Set() });
      by.get(g).codes.add(c);
    }
  }
  const list = [];
  for (const g of by.values()) {
    const scored = [...g.codes].map((c) => rsScores.scores[ticker(c)]).filter((v) => v != null);
    if (!scored.length) continue;
    const days = [...g.codes].map((c) => rsScores.stats?.[ticker(c)]?.[8]).filter((v) => v != null);
    list.push({ ...g, codes: [...g.codes], avg: scored.reduce((a, b) => a + b, 0) / scored.length, day: days.length ? days.reduce((a, b) => a + b, 0) / days.length : null });
  }
  list.sort((a, b) => b.avg - a.avg);
  list.forEach((g, i) => { g.rank = i + 1; g.pct = Math.round(99 - (98 * i) / Math.max(1, list.length - 1)); });
  groupMemo = list.length ? { key, list } : null;
  return list;
}
const groupInfo = (code) => groupRanks().find((g) => g.name === groupOf[code]) || null;
/** A group as a list of its members (both indexes), strongest RS first. */
function openGroup(name) {
  const g = groupRanks().find((x) => x.name === name);
  if (!g) return;
  state.groupList = { id: 'group:' + name, name, codes: [...g.codes], readonly: true, follows: `the ${name} group (S&P 500 and 400)` };
  state.lists.active = state.groupList.id;
  saveLists();
  state.sort = { key: 'rs', dir: -1 };
  $('#wlRows').scrollTop = 0;
  renderWatchlist();
  pollQuotes();
  document.dispatchEvent(new CustomEvent('chartdesk:list'));
}
function groupLine(code) {
  const g = groupInfo(code);
  if (!g) return groupOf[code] ? `<div class="dt-grp">${esc(groupOf[code])}</div>` : '';
  const n = groupRanks().length;
  const cls = g.pct >= 80 ? 'up' : g.pct < 40 ? 'down' : '';
  return `<button class="dt-grp" data-group="${esc(g.name)}" title="Industry groups ranked by their members' average RS score (S&amp;P 500 and 400). Click for the group's stocks.">${esc(g.name)} <span class="grp-rank ${cls}">group #${g.rank} of ${n}</span></button>`;
}

// ---------------------------------------------------------------- portfolio analytics
let pf = null; // { results: { key: replay result }, groups: [{ key, name }] }
let pfTab = store.get('pfTab', 'all');
let pfChart = null;
async function openPortfolio() {
  const d = $('#pfDlg');
  if (!d.open) d.showModal();
  if (!pf) await loadPortfolio();
  renderPortfolio();
}
/** Each traded stock's daily closes since the books began (and SPY's), then every book replayed. */
async function loadPortfolio() {
  const prov = state.provider;
  if (prov?.kind !== 'eodhd' || !state.book) return;
  const books = state.book.books;
  const firstT = Math.min(...books.flatMap((b) => b.timeline.map((e) => e.t)));
  if (!Number.isFinite(firstT)) { pf = { empty: true }; return; }
  const from = new Date((firstT - 7 * 86400) * 1000).toISOString().slice(0, 10);
  const tickers = [...new Set(books.flatMap((b) => b.timeline.map((e) => e.ticker)))];
  $('#pfBody').innerHTML = `<div class="heat-empty">Loading ${tickers.length} stocks' prices since ${esc(fmtDate(from))}…</div>`;
  const rows = new Map();
  const queue = [...tickers];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const t = queue.shift();
      try { const r = await prov.since(codeOf(t), from); rows.set(t, r); noteSplits(codeOf(t), r, { quiet: true }); } catch { /* valued at cost */ }
    }
  }));
  const spyRows = await prov.since(benchCode(), from).catch(() => null);
  if (!spyRows?.length) { pf = { error: `${ticker(benchCode())}'s prices didn't load.` }; return; }
  const days = spyRows.map((r) => ({ time: r.time, date: new Date(r.time * 1000).toISOString().slice(0, 10) }));
  const spy = { open: spyRows.map((r) => r.open), close: spyRows.map((r) => r.close) };
  // each stock's close on each day (split-adjusted, the last one carried over a missing day)
  const closes = new Map();
  for (const [t, r] of rows) {
    const adj = splitAdjusted(r);
    const byDay = new Map(adj.map((x) => [x.time, x.close]));
    let last = null;
    closes.set(t, days.map((d) => { const c = byDay.get(d.time); if (c != null) last = c; return last; }));
  }
  const priceOf = (t, i) => closes.get(t)?.[i] ?? null;
  const live = state.book.books; // read again after the splits found above
  const results = {};
  for (const b of live) results[b.id] = replay(b, days, priceOf, spy);
  const monthly = live.filter((b) => b.kind === 'monthly');
  results.all = combine(live.map((b) => results[b.id]));
  if (monthly.length > 1) results.monthly = combine(monthly.map((b) => results[b.id]));
  const groups = [{ key: 'all', name: 'All books' }, ...(results.monthly ? [{ key: 'monthly', name: 'Monthly total' }] : []), ...live.map((b) => ({ key: b.id, name: b.label }))];
  pf = { results, groups, asOf: days[days.length - 1].time, books: live };
}
function renderPortfolio() {
  const body = $('#pfBody');
  if (!pf) return;
  if (pf.error || pf.empty) { body.innerHTML = `<div class="heat-empty">${esc(pf.error || 'No fills in your books yet.')}</div>`; return; }
  if (!pf.groups.some((g) => g.key === pfTab)) pfTab = 'all';
  $('#pfTabs').innerHTML = pf.groups.map((g) => `<button data-pf="${esc(g.key)}" aria-pressed="${g.key === pfTab}">${esc(g.name)}</button>`).join('');
  const s = stats(pf.results[pfTab]);
  if (!s) { body.innerHTML = '<div class="heat-empty">Not enough history for this book yet.</div>'; return; }
  const money = (v) => `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  const stat = (k, v, cls = '', title = '') => `<div class="pf-stat"${title ? ` title="${esc(title)}"` : ''}><span>${k}</span><b class="${cls}">${v}</b></div>`;
  const pl = s.value - s.start;
  // exposure by sector: open positions at the last close
  const bySector = new Map();
  for (const o of s.open) {
    const sec = sectorOf[codeOf(o.ticker)] || 'Other';
    bySector.set(sec, (bySector.get(sec) || 0) + o.value);
  }
  const invested = [...bySector.values()].reduce((a, b) => a + b, 0);
  const sectors = [...bySector.entries()].sort((a, b) => b[1] - a[1]);
  body.innerHTML = `
    <div class="pf-head ${pl >= 0 ? 'win' : 'loss'}"><div><b>${money(s.value)}</b><span>${pl >= 0 ? '+' : '−'}$${Math.abs(pl).toLocaleString('en-US', { maximumFractionDigits: 0 })} · ${fmtPct(s.ret)} since ${esc(fmtDate(s.first))}</span></div>
      <div class="pf-vs ${dirClass(s.vs)}">${s.vs >= 0 ? 'Ahead of' : 'Behind'} ${esc(ticker(benchCode()))} by ${Math.abs(s.vs).toFixed(2)} pts<span>${esc(ticker(benchCode()))} ${fmtPct(s.spyRet)}, the same cash at the open of the first day</span></div></div>
    <div class="pf-chart" id="pfChart"></div>
    <div class="pf-stats">
      ${stat('Max drawdown', fmtPct(s.maxDD), s.maxDD < -10 ? 'down' : '', 'The largest fall from a high in the book’s return')}
      ${stat('Closed trades', String(s.closed))}
      ${stat('Win rate', s.winRate == null ? '—' : `${s.winRate.toFixed(0)}%`, s.winRate == null ? '' : s.winRate >= 50 ? 'up' : 'down')}
      ${stat('Average win', s.avgWin == null ? '—' : fmtPct(s.avgWin), 'up')}
      ${stat('Average loss', s.avgLoss == null ? '—' : fmtPct(s.avgLoss), 'down')}
      ${stat('Profit factor', s.profitFactor == null ? '—' : s.profitFactor.toFixed(2), s.profitFactor == null ? '' : s.profitFactor >= 1 ? 'up' : 'down', 'Gross gains over gross losses on closed trades')}
      ${stat('Open positions', String(s.open.length))}
      ${stat('Invested', s.value > 0 ? `${((invested / s.value) * 100).toFixed(0)}%` : '—', '', 'Open positions as a share of the book (the rest is cash)')}
    </div>
    <div class="pf-cols">
      <div><div class="td-sec">Exposure by sector</div>
        ${sectors.length ? sectors.map(([name, v]) => `<div class="pf-bar"><span>${esc(name)}</span><i><b style="width:${((v / invested) * 100).toFixed(1)}%"></b></i><em>${((v / invested) * 100).toFixed(0)}%</em></div>`).join('') : '<p class="td-empty">No open positions.</p>'}</div>
      <div><div class="td-sec">Recent closed trades</div>
        ${s.trades.length ? `<div class="td-list">${s.trades.slice(0, 8).map((t) => `<button class="td-row" data-code="${esc(codeOf(t.ticker))}">${avatar(codeOf(t.ticker))}<span class="td-t"><b>${esc(t.ticker)}</b><small>${esc(fmtWhen(etDay(t.opened), { withTime: false }))} → ${esc(fmtWhen(etDay(t.closed), { withTime: false }))}</small></span><span class="td-v ${dirClass(t.pnl)}">${t.pct == null ? '' : fmtPct(t.pct)}<small>${t.pnl >= 0 ? '+' : '−'}$${Math.abs(t.pnl).toFixed(0)}</small></span></button>`).join('')}</div>` : '<p class="td-empty">No closed trades yet.</p>'}</div>
    </div>
    <p class="td-note">Replayed from the ledger, valued at each day's close (as of ${esc(fmtWhen(pf.asOf, { withTime: false }))}). The start is the cash before the first fill; ${esc(ticker(benchCode()))} gets the same cash at the open of the first day. A group adds each book's cash and ${esc(ticker(benchCode()))} on its own first day.</p>`;
  drawPfChart(s);
}
function drawPfChart(s) {
  const host = $('#pfChart');
  if (!host || !LC) return;
  readTheme();
  pfChart?.remove();
  pfChart = LC.createChart(host, {
    autoSize: true,
    layout: { background: { type: LC.ColorType.Solid, color: 'transparent' }, textColor: TH.muted, fontSize: 11, fontFamily: TH.fontNum, attributionLogo: false },
    grid: { vertLines: { visible: false }, horzLines: { color: TH.grid } },
    rightPriceScale: { borderVisible: false }, timeScale: { borderVisible: false, fixLeftEdge: true, fixRightEdge: true },
    crosshair: { horzLine: { labelBackgroundColor: TH.text }, vertLine: { labelBackgroundColor: TH.text } },
    handleScroll: false, handleScale: false,
  });
  const pct = { type: 'custom', formatter: (v) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}%`, minMove: 0.01 };
  const book = pfChart.addSeries(LC.AreaSeries ?? LC.LineSeries, { lineColor: TH.accent, color: TH.accent, topColor: withAlpha(TH.accent, 0.22), bottomColor: withAlpha(TH.accent, 0.02), lineWidth: 2, priceFormat: pct, title: 'Book' });
  const spy = pfChart.addSeries(LC.LineSeries, { color: TH.bench, lineWidth: 1.5, lineStyle: LC.LineStyle.Dashed, priceFormat: pct, title: ticker(benchCode()) });
  book.setData(s.series.map((x) => ({ time: x.time, value: x.ret })));
  spy.setData(s.series.map((x) => ({ time: x.time, value: x.spy })));
  book.createPriceLine({ price: 0, color: TH.faint, lineWidth: 1, lineStyle: LC.LineStyle.Dotted, axisLabelVisible: false });
  pfChart.timeScale().fitContent();
}
function bindPortfolio() {
  $('#pfBtn').addEventListener('click', () => openPortfolio());
  $('#pfClose').addEventListener('click', () => $('#pfDlg').close());
  $('#pfDlg').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) { e.currentTarget.close(); return; }
    const tab = e.target.closest('[data-pf]');
    if (tab) { pfTab = tab.dataset.pf; store.set('pfTab', pfTab); renderPortfolio(); return; }
    const row = e.target.closest('[data-code]');
    if (row) { $('#pfDlg').close(); selectSymbol(row.dataset.code); document.dispatchEvent(new CustomEvent('chartdesk:open')); }
  });
}

// ---------------------------------------------------------------- bases, pivots and tightness (on demand)
let baseSeries = [];
let pivotLine = null;
/** Bases (pivot line, low line, a label) and tightness marks on daily and weekly charts, when switched on. */
function drawPatterns(times, vma) {
  for (const s of baseSeries) { try { chart.removeSeries(s); } catch { /* gone */ } }
  baseSeries = [];
  if (pivotLine) { try { candles.removePriceLine(pivotLine); } catch { /* gone */ } pivotLine = null; }
  const bars = state.bars;
  const daily = state.tf === 'D' || state.tf === 'W';
  const marks = [];
  state.bases = [];
  if (daily && settings.showBases) {
    state.bases = findBases(bars, state.tf);
    const lineOpts = { priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
    for (const b of state.bases) {
      const end = b.broke ? b.e : bars.length - 1;
      const top = chart.addSeries(LC.LineSeries, { ...lineOpts, color: TH.accent, lineWidth: 2 }, 0);
      top.setData([{ time: times[b.pivotAt], value: b.pivot }, { time: times[end], value: b.pivot }]);
      const low = chart.addSeries(LC.LineSeries, { ...lineOpts, color: withAlpha(TH.accent, 0.55), lineWidth: 1, lineStyle: LC.LineStyle.Dashed }, 0);
      low.setData([{ time: times[b.s], value: b.low }, { time: times[end], value: b.low }]);
      baseSeries.push(top, low);
      const vcp = b.vcp ? ` · VCP ${b.drops.map((d) => Math.round(d)).join('→')}` : '';
      marks.push({ time: times[b.s], position: 'aboveBar', shape: 'circle', size: 0, color: TH.accent, text: `${b.type} ${b.weeks}w −${Math.round(b.depth)}%${vcp}` });
    }
    // the base still forming: its pivot on the price axis
    const cur = state.bases.find((b) => !b.broke);
    if (cur) {
      pivotLine = candles.createPriceLine({ price: cur.pivot, color: TH.accent, lineWidth: 1, lineStyle: LC.LineStyle.Dashed, axisLabelVisible: true, axisLabelColor: TH.accent, axisLabelTextColor: TH.onAccent });
    }
  }
  if (daily && settings.showTight) {
    for (const x of findTight(bars, state.tf, vma)) {
      const amber = TH.amber || '#c98512';
      if (x.kind === 'inside') marks.push({ time: times[x.i], position: 'aboveBar', shape: 'circle', size: 0.35, color: amber });
      else marks.push({ time: times[x.i], position: 'belowBar', shape: 'circle', size: 0, color: amber, text: { tight: 'Tight', '3wt': '3WT', vdu: 'VDU' }[x.kind] }); // below: base labels sit above
    }
  }
  marks.sort((a, b) => a.time - b.time);
  setMarkersSafe(patMarks, marks);
}
/** The two legend chips (daily and weekly charts). */
function patternChips() {
  if (state.tf !== 'D' && state.tf !== 'W') return '';
  if (studio()) { // only the ones switched on (the palette and Settings switch them)
    const on = (k) => settings[k];
    if (!on('showBases') && !on('showTight')) return '';
  }
  const cur = settings.showBases ? state.bases?.find((b) => !b.broke) : null;
  const last = state.bars[state.bars.length - 1];
  const gap = cur && last ? (cur.pivot / last.close - 1) * 100 : null;
  return (studio() && !settings.showBases ? '' : `<button class="ma-chip${settings.showBases ? '' : ' off'}" data-pat="showBases" title="${settings.showBases ? 'Hide' : 'Show'} bases with their pivot (buy point): flat, cup, cup with handle, with depth, length and volatility contraction"><i class="pat-sw bases"></i>Bases${cur ? `<span class="v">pivot ${fmtNum(cur.pivot, precisionOf(state.code, cur.pivot))}${gap != null ? ` (${gap >= 0 ? '' : '−'}${Math.abs(gap).toFixed(1)}% ${gap >= 0 ? 'above' : 'below'})` : ''}</span>` : ''}</button>`)
    + (studio() && !settings.showTight ? '' : `<button class="ma-chip${settings.showTight ? '' : ' off'}" data-pat="showTight" title="${settings.showTight ? 'Hide' : 'Show'} tightness: inside ${state.tf === 'W' ? 'weeks and three weeks tight (3WT)' : 'days (dots), tight closes and volume dry-up (VDU)'}"><i class="pat-sw tight"></i>Tight</button>`);
}
function togglePattern(key) {
  settings[key] = !settings[key];
  saveSettings();
  const range = chart.timeScale().getVisibleLogicalRange();
  setBars(state.bars, { keepRange: true });
  if (range) chart.timeScale().setVisibleLogicalRange(range);
}

// ---------------------------------------------------------------- watchlists
/** What another device changed (or the first pull brought): put it on screen. */
function applySynced(keys, { initial = false } = {}) {
  if (!keys.length) return;
  if (keys.includes('settings')) {
    Object.assign(settings, store.get('settings', {}));
    applyThemeSetting();
    if (!initial && state.bars.length) { themeChart(); setBars(state.bars, { keepRange: true }); }
  }
  if (keys.includes('scan')) state.scan = { view: 'price', rs80: false, near: false, above50: false, bo: false, sector: '', ...store.get('scan', {}) };
  if (keys.includes('magnet') && drawings) drawings.magnet = store.get('magnet', true); // not setMagnet: that would save it again
  if (initial) return;
  if (keys.some((k) => k.startsWith('lists.')) && state.lists) {
    const keep = state.lists.active; // the list open on this device stays open
    loadLists();
    if (/^(book|next|index|ext):/.test(keep) || state.lists.lists.some((l) => l.id === keep)) state.lists.active = keep;
  }
  if (keys.includes('drawings.' + state.code)) drawings.setSymbol(state.code);
  renderWatchlist();
  renderSyncInfo();
}
function renderSyncInfo() {
  const el = $('#syncInfo');
  if (!el) return;
  el.textContent = state.provider?.kind !== 'eodhd' ? 'Your setup is kept in this browser only (sample data).'
    : syncState.error ? `Not synced: ${syncState.error}`
      : syncState.at ? `Your settings, watchlists and drawings are saved on your relay and shared with your other devices (last synced ${fmtWhen(syncState.at / 1000).split(', ')[1]}).`
        : 'Your settings, watchlists and drawings are saved on your relay and shared with your other devices.';
}
function loadLists() {
  const key = 'lists.' + state.provider.kind;
  let data = store.get(key, null);
  if (!data?.lists?.length) {
    data = { active: state.provider.defaultLists()[0].id, lists: state.provider.defaultLists() };
  }
  if (!/^(book|next|index|ext|group):/.test(String(data.active)) && !data.lists.some((l) => l.id === data.active)) data.active = data.lists[0].id;
  state.lists = data;
}
const saveLists = () => store.set('lists.' + state.provider.kind, state.lists);
const activeList = () => (state.groupList?.id === state.lists.active ? state.groupList : null)
  || state.bookLists?.find((l) => l.id === state.lists.active)
  || state.indexLists?.find((l) => l.id === state.lists.active)
  || state.nextLists?.find((l) => l.id === state.lists.active)
  || state.lists.lists.find((l) => l.id === state.lists.active) || state.lists.lists[0];

function sortedCodes() {
  let codes = [...activeList().codes];
  const f = state.scan;
  if (f.rs80) codes = codes.filter((c) => (rsRating(c, null)?.rating ?? 0) >= 80);
  if (f.near) codes = codes.filter((c) => { const o = scanStats(c).offHigh; return o != null && o >= -15; });
  if (f.above50) codes = codes.filter((c) => scanStats(c).above50 === true);
  if (f.sector) codes = codes.filter((c) => sectorOf[c] === f.sector);
  if (f.bo) codes = codes.filter((c) => breakoutOf(c));
  // the movers list: biggest extended-hours gain first, unless another sort is picked
  const { key, dir } = activeList().ext && !state.sort.key ? { key: 'extc', dir: -1 } : state.sort;
  if (!key) return codes;
  const val = (c) => {
    const q = state.quotes.get(c);
    if (key === 'sym') return ticker(c);
    if (key === 'rs') return rsRating(c, null)?.rating ?? null;
    if (key === 'offhi') return scanStats(c).offHigh;
    if (key === 'adr') return scanStats(c).adr;
    if (key === 'earn') { const d = scanStats(c).earnDays; return d == null ? null : -d; } // soonest first when descending
    if (key === 'extc') return extShown(c)?.pct ?? null;
    if (key === 'extp') return extShown(c)?.price ?? null;
    if (!q) return null;
    return key === 'last' ? q.price : q.changeP;
  };
  // stocks without the figure go last, either way round
  return codes.map((c) => [c, val(c)]).sort((a, b) => {
    if (a[1] == null || b[1] == null || Number.isNaN(a[1]) || Number.isNaN(b[1])) return (a[1] == null || Number.isNaN(a[1]) ? 1 : 0) - (b[1] == null || Number.isNaN(b[1]) ? 1 : 0);
    return (typeof a[1] === 'string' ? a[1].localeCompare(b[1]) : a[1] - b[1]) * dir;
  }).map(([c]) => c);
}
const prevPrice = new Map();
const lastFlash = new Map();
/** Compact rows for a list: the S&P lists start compact, your own lists comfortable; a choice is kept per list. */
function isDense(list = activeList()) {
  const d = settings.density?.[list.id];
  return d ? d === 'compact' : String(list.id).startsWith('index:');
}
function toggleDensity() {
  const list = activeList();
  settings.density = { ...(settings.density || {}), [list.id]: isDense(list) ? 'comfortable' : 'compact' };
  saveSettings();
  renderWatchlist();
  requestAnimationFrame(() => $('#wlRows').dispatchEvent(new Event('scroll')));
}
function renderWatchlist() {
  lastListDraw = Date.now();
  const list = activeList();
  if (list.ext) list.name = extListName();
  renderScanBar(list);
  renderPager();
  renderListPager();
  $('#listName').textContent = list.name;
  $('#addBtn').disabled = !!list.readonly;
  $('#addBtn').title = list.readonly ? `${list.name} follows ${list.follows || 'your book'}` : `Add a symbol to ${list.name}`;
  for (const h of $$('.wl-cols [data-sort]')) {
    h.dataset.dir = state.sort.key === h.dataset.sort ? (state.sort.dir > 0 ? 'asc' : 'desc') : '';
  }
  const rows = $('#wlRows');
  const codes = sortedCodes();
  const dense = isDense(list) && !isPhone(); // a phone keeps its own two-line rows
  if (rows.classList.contains('dense') !== dense) { rows.classList.toggle('dense', dense); rowH = dense ? 32 : 46; }
  const filtered = scanFiltering();
  $('#wlCount').textContent = filtered ? `${codes.length} of ${list.codes.length}` : '';
  if (!codes.length && filtered) {
    rows.innerHTML = '<div class="wl-empty">No stocks pass these filters.<br><button class="link" id="clearFilters">Clear the filters</button></div>';
    $('#clearFilters')?.addEventListener('click', () => { Object.assign(state.scan, { rs80: false, near: false, above50: false, bo: false, sector: '' }); store.set('scan', state.scan); renderWatchlist(); });
    return;
  }
  if (!codes.length) {
    rows.innerHTML = list.readonly
      ? '<div class="wl-empty">This book holds no stocks right now.</div>'
      : '<div class="wl-empty">This list is empty.<br><button class="link" id="emptyAdd">Add a symbol</button></div>';
    $('#emptyAdd')?.addEventListener('click', () => openSearch('add'));
    return;
  }
  let from = 0;
  let to = codes.length;
  const big = codes.length > BIG;
  if (big) {
    const h = rows.clientHeight || 600;
    from = Math.max(0, Math.floor(rows.scrollTop / rowH) - 10);
    to = Math.min(codes.length, Math.ceil((rows.scrollTop + h) / rowH) + 10);
    state.visibleCodes = codes.slice(Math.floor(rows.scrollTop / rowH), Math.ceil((rows.scrollTop + h) / rowH));
  } else {
    state.visibleCodes = codes;
  }
  loadSparks(state.visibleCodes);
  const keepTop = rows.scrollTop;
  // pre-market and after hours (Studio): the change pill split in two, the day's change and the extended-hours move
  const xh = studio() && !list.ext && state.scan.view !== 'scan' && EXT_SESSIONS.includes(extSession());
  rows.classList.toggle('xh', xh);
  rows.innerHTML = (big ? `<div style="height:${from * rowH}px" aria-hidden="true"></div>` : '') + codes.slice(from, to).map((code) => {
    const q = state.quotes.get(code);
    const p = q ? precisionOf(code, q.price) : 2;
    const was = prevPrice.get(code);
    const calm = Date.now() - (lastFlash.get(code) || 0) < 2000; // a busy symbol (a coin) doesn't flash nonstop
    const flash = q && was != null && q.price !== was && !calm ? (q.price > was ? ' flash-up' : ' flash-down') : '';
    if (flash) lastFlash.set(code, Date.now());
    if (q) prevPrice.set(code, q.price);
    const st = marketStatus(marketKind(metaOf(code)));
    const note = list.notes?.[code];
    return `<div class="wl-row${code === state.code ? ' sel' : ''}${flash}${note?.dim ? ' dim' : ''}" role="option" aria-selected="${code === state.code}" data-code="${esc(code)}" tabindex="-1" title="${esc(note?.title || metaOf(code).name)}">
      <span class="wl-sym">${avatar(code)}<span class="wl-tk">${esc(ticker(code))}</span>${state.book && holdingsOf(state.book, code).length ? '<i class="wl-own" title="In your books"></i>' : ''}${note?.badge ? `<span class="wl-badge${note.badgeClass ? ' ' + note.badgeClass : ''}">${esc(note.badge)}</span>` : ''}${earningsBadge(code)}${boBadge(code)}<i class="mkt-dot ${st.open ? 'open' : ''}${isLive(code) ? ' live' : ''}" title="${isLive(code) ? 'Live' : st.open ? 'Market open' : 'Market closed'}"></i></span>
      ${list.ext ? extCells(code, q, p) : state.scan.view === 'scan' ? scanCells(code) : `${sparkline(code, q)}
      <span class="num last">${q ? `<span class="tick${flash ? (flash.includes('up') ? ' up' : ' down') : ''}">${fmtNum(q.price, p)}</span>` : '<span class="sk sk-num"></span>'}${dayRange(q)}</span>
      ${xh ? extPill(code, q, p) : `<span class="num chgp ${dirClass(q?.change)}" title="${q && Number.isFinite(q.change) ? esc(fmtSigned(q.change, p)) : ''}">${q ? fmtPct(q.changeP) : '<span class="sk sk-chg"></span>'}</span>`}`}
      ${rsCell(code)}
      ${list.readonly ? '' : `<button class="wl-x" data-remove="${esc(code)}" title="Remove ${esc(ticker(code))} from ${esc(list.name)}" aria-label="Remove ${esc(ticker(code))}">${icon('x', 14)}</button>`}
    </div>`;
  }).join('') + (big ? `<div style="height:${(codes.length - to) * rowH}px" aria-hidden="true"></div>` : '');
  if (big) {
    rows.scrollTop = keepTop;
    const first = rows.querySelector('.wl-row');
    if (first?.offsetHeight) rowH = first.offsetHeight;
  }
  if (wlOpen || wlAsk) wlShowOpen(); // an open Remove (or the question) stays through a redraw
}
function scrollRowIntoView() {
  if (isBig()) {
    const rows = $('#wlRows');
    const i = sortedCodes().indexOf(state.code);
    if (i < 0) return;
    const top = i * rowH;
    if (top < rows.scrollTop) rows.scrollTop = top;
    else if (top + rowH > rows.scrollTop + rows.clientHeight) rows.scrollTop = top + rowH - rows.clientHeight;
    renderWatchlist();
    return;
  }
  const el = $(`.wl-row[data-code="${CSS.escape(state.code)}"]`);
  el?.scrollIntoView({ block: 'nearest' });
}
function moveSelection(step) {
  const codes = sortedCodes();
  if (!codes.length) return;
  let i = codes.indexOf(state.code);
  i = i < 0 ? 0 : (i + step + codes.length) % codes.length;
  selectSymbol(codes[i]);
}
function addToList(code) {
  const list = activeList();
  if (list.readonly) {
    toast(`${list.name} follows ${list.follows || 'your book'}. Switch to one of your own lists to add ${ticker(code)}.`);
    return;
  }
  if (!list.codes.includes(code)) {
    list.codes.push(code);
    saveLists();
    toast(`Added ${ticker(code)} to ${list.name}`);
  }
  renderWatchlist();
  pollQuotes();
}
function removeFromList(code, { undo = true } = {}) {
  const list = activeList();
  const at = list.codes.indexOf(code);
  if (at < 0) return;
  list.codes = list.codes.filter((c) => c !== code);
  if (wlOpen === code) wlOpen = null;
  if (wlAsk === code) wlAsk = null;
  saveLists();
  renderWatchlist();
  if (undo) {
    toastAction(`Removed ${ticker(code)} from ${list.name}`, 'Undo', () => {
      if (list.codes.includes(code)) return;
      list.codes.splice(Math.min(at, list.codes.length), 0, code);
      saveLists();
      renderWatchlist();
      if (qsOpen()) qsRender();
    });
  }
}

// ---------------------------------------------------------------- swipe a row to remove it (the phone)
/**
 * Swipe a row left (a clear sideways swipe) to show Remove; tap Remove and the row itself asks: "Remove MSFT? from
 * Core", Cancel or Remove. Nothing is removed without that second tap, and Undo follows. A tap anywhere else, or a
 * scroll, closes it; it stays put through the list's redraws (new prices). Lists you can't edit don't swipe.
 */
const SWIPE_W = 96;
let wlOpen = null; // the code whose Remove shows
let wlAsk = null; // the code whose row asks
function wlShowOpen() {
  for (const r of $$('#wlRows .wl-row.swiped')) if (r.dataset.code !== wlOpen) { r.classList.remove('swiped'); r.style.removeProperty('--sw'); }
  for (const r of $$('#wlRows .wl-row.asking')) if (r.dataset.code !== wlAsk) { r.classList.remove('asking'); r.querySelector('.wl-ask')?.remove(); }
  if (wlOpen) {
    const r = $(`#wlRows .wl-row[data-code="${CSS.escape(wlOpen)}"]`);
    if (r && r.querySelector('.wl-x')) { r.classList.add('swiped'); r.style.setProperty('--sw', `${-SWIPE_W}px`); }
  }
  if (wlAsk) {
    const r = $(`#wlRows .wl-row[data-code="${CSS.escape(wlAsk)}"]`);
    if (r && !r.querySelector('.wl-ask')) {
      r.classList.add('asking');
      r.insertAdjacentHTML('beforeend', `<div class="wl-ask" role="alertdialog" aria-label="Remove ${esc(ticker(wlAsk))}?"><span>Remove <b>${esc(ticker(wlAsk))}</b>?<small>from ${esc(activeList().name)}</small></span><button type="button" class="no" data-ask="no">Cancel</button><button type="button" class="go" data-ask="rm">Remove</button></div>`);
    }
  }
}
function wlClose() { wlOpen = null; wlAsk = null; wlShowOpen(); }
function bindRowSwipe() {
  const box = $('#wlRows');
  let s = null; // { code, x, y, dx, horiz, base, was }
  let swallow = 0; // the click that ends a swipe is not a tap
  const rowOf = (code) => $(`#wlRows .wl-row[data-code="${CSS.escape(code)}"]`);
  box.addEventListener('touchstart', (e) => {
    s = null;
    if (!isPhone() || e.touches.length !== 1) return;
    const row = e.target.closest('.wl-row');
    if (!row || !row.querySelector('.wl-x') || e.target.closest('.wl-x, .wl-ask')) return;
    if ((wlOpen && wlOpen !== row.dataset.code) || wlAsk) { wlClose(); swallow = Date.now(); return; }
    const was = wlOpen === row.dataset.code;
    if (was) swallow = Date.now(); // a tap on the open row closes it (and isn't a tap on the row)
    s = { code: row.dataset.code, x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0, horiz: null, base: was ? -SWIPE_W : 0, was };
  }, { passive: true });
  box.addEventListener('touchmove', (e) => {
    if (!s) return;
    const dx = e.touches[0].clientX - s.x;
    const dy = e.touches[0].clientY - s.y;
    // only a clear sideways swipe: a scroll that drifts doesn't open it
    if (s.horiz == null && (Math.abs(dx) > 12 || Math.abs(dy) > 10)) s.horiz = Math.abs(dx) > Math.abs(dy) * 1.6;
    if (!s.horiz) return;
    e.preventDefault();
    const row = rowOf(s.code);
    if (!row) return;
    let x = Math.min(0, s.base + dx);
    if (x < -SWIPE_W) x = -SWIPE_W + (x + SWIPE_W) * 0.25; // past Remove it only stretches a little
    s.dx = x;
    row.classList.add('swiping', 'swiped');
    row.style.setProperty('--sw', `${x}px`);
  }, { passive: false });
  const end = () => {
    if (!s) return;
    const st = s;
    s = null;
    if (!st.horiz) {
      if (st.was) { swallow = Date.now(); wlClose(); }
      return;
    }
    swallow = Date.now();
    const row = rowOf(st.code);
    row?.classList.remove('swiping');
    wlOpen = st.dx < -56 ? st.code : null;
    if (row && !wlOpen) { row.classList.remove('swiped'); row.style.removeProperty('--sw'); }
    wlShowOpen();
  };
  box.addEventListener('touchend', end);
  box.addEventListener('touchcancel', end);
  box.addEventListener('click', (e) => {
    const ask = e.target.closest('.wl-ask');
    const x = e.target.closest('.wl-x');
    if (ask || (x && isPhone())) { e.stopImmediatePropagation(); e.preventDefault(); }
    if (ask) {
      const b = e.target.closest('[data-ask]');
      if (b?.dataset.ask === 'rm') { const code = wlAsk; wlClose(); if (code) removeFromList(code); }
      else if (b) wlClose();
      return;
    }
    // Remove: the row asks first (the desktop's ✕ removes at once, with Undo)
    if (x && isPhone()) { wlAsk = x.dataset.remove; wlOpen = null; wlShowOpen(); return; }
    // a tap on an open row closes it rather than opening its chart
    if (Date.now() - swallow < 600 || ((wlOpen || wlAsk) && e.target.closest('.wl-row'))) {
      e.stopImmediatePropagation();
      e.preventDefault();
      if (Date.now() - swallow >= 600) wlClose();
    }
  }, true);
  document.addEventListener('pointerdown', (e) => { if ((wlOpen || wlAsk) && !e.target.closest('#wlRows')) wlClose(); }, true);
  box.addEventListener('scroll', () => { if ((wlOpen || wlAsk) && !s) wlClose(); }, { passive: true });
}
/** A toast with one action button (Undo). */
function toastAction(text, label, fn, ms = 6000) {
  const host = $('#toasts');
  const el = document.createElement('div');
  el.className = 'toast act';
  el.innerHTML = `<span>${esc(text)}</span><button type="button">${esc(label)}</button>`;
  el.querySelector('button').addEventListener('click', () => { fn(); el.remove(); });
  host.append(el);
  setTimeout(() => el.classList.add('out'), ms);
  setTimeout(() => el.remove(), ms + 500);
}

// ---------------------------------------------------------------- details
const PERIODS = [
  ['1W', { days: 7 }], ['1M', { months: 1 }], ['3M', { months: 3 }], ['6M', { months: 6 }],
  ['YTD', 'ytd'], ['1Y', { months: 12 }], ['3Y', { months: 36 }], ['5Y', { months: 60 }],
];
/**
 * The row a period's return starts from, counted as TradingView counts: the close on the same calendar date that
 * long before the latest one (or the last session before it); YTD from last year's final close.
 */
function periodStart(rows, period) {
  const last = rows[rows.length - 1];
  const d = new Date(last.time * 1000);
  let target;
  if (period === 'ytd') {
    target = Date.UTC(d.getUTCFullYear(), 0, 1) / 1000 - 1;
  } else if (period.days) {
    target = last.time - period.days * 86400;
  } else {
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() - period.months;
    const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    target = Date.UTC(y, m, Math.min(d.getUTCDate(), lastDay)) / 1000;
  }
  if (rows[0].time > target) return null;
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (rows[mid].time <= target) lo = mid; else hi = mid - 1;
  }
  return lo;
}
/** Percent return over a period from unadjusted daily rows: 'price' takes out splits only, 'total' dividends too. */
function periodReturn(rows, period, mode, now) {
  if (!rows?.length || !Number.isFinite(now)) return NaN;
  const i = periodStart(rows, period);
  if (i == null) return NaN;
  const n = rows.length - 1;
  if (mode === 'total') {
    const f = (r) => (r.adj && r.close ? r.adj / r.close : 1);
    return ((now * f(rows[n])) / (rows[i].close * f(rows[i])) - 1) * 100;
  }
  const s = splitAdjusted(rows);
  return (now / s[i].close - 1) * 100;
}
function renderDetails() {
  const el = $('#details');
  const code = state.code;
  if (studio() && !state.hovering) renderStory(); // the story line reads the same figures
  if (!code) { el.innerHTML = ''; return; }
  const m = metaOf(code);
  const kind = marketKind(m);
  const d = state.daily;
  const q = state.quotes.get(code);
  const last = d?.length ? d[d.length - 1] : null;
  const price = q?.price ?? last?.close;
  const p = Number.isFinite(price) ? precisionOf(code, price) : 2;
  const change = q ? q.change : last && d.length > 1 ? last.close - d[d.length - 2].close : NaN;
  const changeP = q ? q.changeP : last && d.length > 1 ? (change / d[d.length - 2].close) * 100 : NaN;
  const st = marketStatus(kind);
  // the browser tab: ticker, price and the day's change, e.g. "AAPL 358.54 ▲0.83% · Chart Desk"
  if (Number.isFinite(price)) {
    const arrow = changeP > 0 ? '\u25B2' : changeP < 0 ? '\u25BC' : '';
    document.title = `${ticker(code)} ${fmtNum(price, p)}${Number.isFinite(changeP) ? ` ${arrow}${Math.abs(changeP).toFixed(2)}%` : ''} \u00b7 Chart Desk`;
  } else {
    document.title = `${ticker(code)} \u00b7 Chart Desk`;
  }
  const statusText = st.open
    ? (kind === 'crypto' ? 'Trades around the clock' : `Market open${st.closes ? ` · closes ${fmtWhen(st.closes).split(', ')[1]}` : ''}`)
    : `Market closed${st.next ? ` · opens ${fmtWhen(st.next)}` : ''}`;
  const liveQuote = q && state.provider.live;
  const updated = liveQuote ? q.time : last ? last.time : null;
  posSeries.length = 0;
  const reading = posScrub;

  let html = `
    <div class="dt-head">${avatar(code)}<div class="dt-id"><div class="dt-sym">${esc(ticker(code))}</div><div class="dt-name">${esc(m.name)}</div></div></div>
    ${studio() ? dtHero(code) : ''}
    <div class="dt-ex">${esc([m.exchange === 'US' ? 'US listing' : m.exchange, m.type, m.currency].filter(Boolean).join(' · '))}${capHtml(code, price)}</div>
    ${groupLine(code)}
    <div class="dt-price"><span class="dt-big">${fmtNum(price, p)}</span><span class="dt-cur">${esc(m.currency || '')}</span>
      <span class="dt-chg ${dirClass(change)}">${fmtSigned(change, p)}&nbsp; ${fmtPct(changeP)}</span></div>
    <div class="dt-status"><i class="mkt-dot ${st.open ? 'open' : ''}"></i>${esc(statusText)}</div>${extDetail(code)}
    ${updated ? `<div class="dt-upd">${liveQuote ? 'Last quote' : 'Last close'} ${esc(fmtWhen(updated, { withTime: !!liveQuote }))}</div>` : ''}
    ${earningsLine(code)}${newsHtml(code)}`;

  if (!d) {
    html += `<div class="dt-loading">Loading statistics…</div>`;
  } else if (d.length > 30) {
    const n = d.length;
    const closes = d.map((b) => b.close);
    const yr = d.slice(-252);
    const hi52 = Math.max(...yr.map((b) => b.high));
    const lo52 = Math.min(...yr.map((b) => b.low));
    const dayLo = q?.low ?? last.low;
    const dayHi = q?.high ?? last.high;
    const avgVol = d.slice(-31, -1).reduce((s, b) => s + b.volume, 0) / Math.min(30, n - 1);
    const todayVol = q?.volume ?? last.volume;
    const sma50 = sma(closes, 50)[n - 1];
    const sma200 = sma(closes, 200)[n - 1];
    const a14 = atr(d, 14);
    const a40 = atr(d, 40);
    const mom = n > 63 ? (closes[n - 1 - 21] / closes[n - 1 - 63] - 1) * 100 : NaN;
    const rangeBar = (lo, hi, v, label) => {
      const pos = hi > lo ? Math.max(0, Math.min(1, (v - lo) / (hi - lo))) : 0.5;
      return `<div class="dt-block"><div class="dt-lbl">${label}</div>
        <div class="rng" role="img" aria-label="${label}: ${fmtNum(v, p)} between ${fmtNum(lo, p)} and ${fmtNum(hi, p)}"><span class="rng-fill" style="width:${(pos * 100).toFixed(1)}%"></span><i style="left:${(pos * 100).toFixed(1)}%"></i></div>
        <div class="rng-ends"><span>${fmtNum(lo, p)}</span><span>${fmtNum(hi, p)}</span></div></div>`;
    };
    html += rangeBar(dayLo, dayHi, price, kind === 'crypto' ? "Today's range (UTC day)" : "Day's range");
    html += rangeBar(lo52, hi52, price, '52-week range');
    if (avgVol > 0) {
      const share = todayVol / (todayVol + avgVol);
      html += `<div class="dt-block"><div class="dt-vol"><div><div class="dt-lbl">Volume</div><div class="dt-num">${fmtVol(todayVol)}</div></div>
        <div class="ta-r"><div class="dt-lbl">Avg. volume (30D)</div><div class="dt-num">${fmtVol(avgVol)}</div></div></div>
        <div class="vbar"><span style="width:${(share * 100).toFixed(1)}%"></span></div></div>`;
    }
    // Returns: from the unadjusted rows, Price (splits taken out) or Total (dividends too), as TradingView shows them.
    const mode = settings.perfMode === 'total' ? 'total' : 'price';
    const rows = state.curDaily;
    const benchRows = code !== benchCode() ? state.benchDailyRaw : null;
    const benchNow = benchRows?.length ? state.quotes.get(benchCode())?.price ?? benchRows[benchRows.length - 1].close : NaN;
    const bt = esc(ticker(benchCode()));
    html += bookHtml(price, p);
    html += fundHtml(code);
    html += `<div class="dt-block"><div class="perf-h"><div class="dt-lbl">Returns${benchRows ? ` <span class="lbl-note">\u00b7 ${bt} below</span>` : ''}</div>
      <div class="perf-mode" role="group" aria-label="Returns">
        <button data-perf="price" aria-pressed="${mode === 'price'}" title="Price change, adjusted for splits">Price</button>
        <button data-perf="total" aria-pressed="${mode === 'total'}" title="With dividends reinvested">Total</button>
      </div></div><div class="perf">${PERIODS.map(([lbl, period]) => {
      const v = periodReturn(rows, period, mode, price);
      const b = benchRows ? periodReturn(benchRows, period, mode, benchNow) : NaN;
      return `<div class="perf-cell ${dirClass(v)}"><span>${fmtPct(v)}</span><small>${lbl}</small>${benchRows ? `<small class="perf-b ${dirClass(v - b)}" title="${bt} over the same period">${fmtPct(b)}</small>` : ''}</div>`;
    }).join('')}</div></div>`;
    const stat = (k, v, cls = '', title = '') => `<div class="st"${title ? ` title="${esc(title)}"` : ''}><dt>${k}</dt><dd class="${cls}">${v}</dd></div>`;
    html += `<div class="dt-block"><div class="dt-lbl">Key stats</div><dl class="stats">
      ${stat('ATR (14)', a14 ? `${fmtNum(a14, p)} <small>${(a14 / price * 100).toFixed(2)}%</small>` : '—', '', "Average true range over 14 days, Wilder's smoothing")}
      ${stat('ATR (40)', a40 ? `${fmtNum(a40, p)} <small>${(a40 / price * 100).toFixed(2)}%</small>` : '—', '', 'Average true range over 40 days')}
      ${stat('vs 50-day SMA', fmtPct((price / sma50 - 1) * 100), dirClass(price - sma50))}
      ${stat('vs 200-day SMA', fmtPct((price / sma200 - 1) * 100), dirClass(price - sma200))}
      ${stat('63–21 momentum', fmtPct(mom), dirClass(mom), 'Return from 63 trading days ago to 21 trading days ago')}
      ${stat('From 52-week high', fmtPct((price / hi52 - 1) * 100), dirClass(price - hi52))}
    </dl></div>`;
  }
  el.innerHTML = html;
  // a day being read stays read through a new price
  if (reading) { const g = el.querySelector(`.pg[data-pg="${reading.k}"]`); if (g && posSeries[reading.k]) posShow(g, reading.j); else posScrub = null; }
}

// ---------------------------------------------------------------- tools & selection
function toggleLockAll() {
  if (!drawings.count()) { toast('No lines on this chart to lock.'); return; }
  const on = !drawings.allLocked();
  drawings.setAllLocked(on);
  renderTools();
  toast(on ? 'Lines on this chart are locked: they can\u2019t be moved by accident.' : 'Lines on this chart are unlocked.');
}
function renderTools(mode = drawings?.mode) {
  for (const b of $$('[data-tool]')) b.setAttribute('aria-pressed', String(b.dataset.tool === mode));
  renderLevelBox(mode);
  $('#magnetBtn').setAttribute('aria-pressed', String(!!drawings?.magnet));
  $('#hideBtn').setAttribute('aria-pressed', String(!!drawings?.hidden));
  $('#hideBtn').innerHTML = icon(drawings?.hidden ? 'eyeOff' : 'eye');
  const locked = !!drawings?.allLocked();
  $('#lockBtn').setAttribute('aria-pressed', String(locked));
  $('#lockBtn').innerHTML = icon(locked ? 'lock' : 'unlock');
  $('#lockBtn').title = locked ? 'Unlock the lines on this chart' : 'Lock the lines on this chart (so they can\u2019t be moved by accident)';
  $('#lockBtn').disabled = !drawings?.count();
  $('#hideBtn').title = drawings?.hidden ? 'Show drawings' : 'Hide drawings';
}
function renderSelBar(sel) {
  const bar = $('#selBar');
  if (!sel) { bar.hidden = true; return; }
  const { type, item } = sel;
  const keys = type === 'hline' ? COLOR_KEYS : COLOR_KEYS.filter((k) => k !== 'auto');
  const color = (k) => (k === 'auto' ? `conic-gradient(${TH.up} 0 50%, ${TH.down} 0 100%)` : TH[k]);
  const label = { auto: 'Auto: green below price, red above', up: 'Green', down: 'Red', accent: 'Blue', amber: 'Amber', muted: 'Gray' };
  const prec = precisionOf(state.code, item.p ?? 1);
  bar.innerHTML = `${type === 'hline'
    ? `<label class="sel-kind">Level <input id="selPrice" class="price-input" inputmode="decimal" autocomplete="off" spellcheck="false" value="${esc(item.p.toFixed(prec))}" aria-label="The line's price; type one and press Enter"></label>`
    : '<span class="sel-kind">Trend line</span>'}
    ${keys.map((k) => `<button class="sw${item.color === k ? ' on' : ''}" data-color="${k}" title="${label[k]}" aria-label="${label[k]}" style="background:${color(k)}"></button>`).join('')}
    <span class="sep"></span>
    <button class="btn icon" data-style title="${item.style === 'dashed' ? 'Solid line' : 'Dashed line'}">${icon(item.style === 'dashed' ? 'solid' : 'dashed')}</button>
    ${type === 'trend' ? `<button class="btn icon" data-extend aria-pressed="${!!item.extend}" title="Extend to the right">${icon('extend')}</button>` : ''}
    <button class="btn icon" data-lock aria-pressed="${!!item.locked}" title="${item.locked ? 'Unlock: let this line be moved again' : 'Lock: keep this line from being moved'}">${icon(item.locked ? 'lock' : 'unlock')}</button>
    <button class="btn icon danger" data-delete title="Delete (Del)">${icon('trash')}</button>`;
  if (item.locked) { const inp = bar.querySelector('#selPrice'); if (inp) inp.disabled = true; }
  bar.hidden = false;
  positionVolLegend();
}
const parsePrice = (v) => {
  const n = Number(String(v).replace(/[,$\s]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
};
/** With the level tool on, a box to type the price instead of clicking the chart. */
function renderLevelBox(mode) {
  const box = $('#levelBox');
  if (mode !== 'hline' || !state.bars.length) { box.hidden = true; return; }
  const last = state.bars[state.bars.length - 1].close;
  const input = $('#levelInput');
  input.value = last.toFixed(precisionOf(state.code, last));
  $('#levelMsg').textContent = '';
  box.hidden = false;
  input.focus();
  input.select();
}

// ---------------------------------------------------------------- ranges
const DAY = 86400;
function sessionsBack(bars, k) {
  if (!bars.length) return 0;
  const kind = marketKind(metaOf(state.code));
  const last = bars[bars.length - 1].time;
  if (kind === 'crypto') return last - k * DAY;
  const dayOf = (t) => Math.floor((t + tzOffset(t, 'America/New_York')) / DAY);
  let seen = 0;
  let cur = null;
  for (let i = bars.length - 1; i >= 0; i--) {
    const dd = dayOf(bars[i].time);
    if (dd !== cur) { seen++; cur = dd; if (seen > k) return bars[i + 1].time; }
  }
  return bars[0].time;
}
const lastT = (bars) => (bars.length ? bars[bars.length - 1].time : 0);
const RANGES = [
  // daily bars from 1M up: EODHD's intraday prices aren't in the plan, so the intraday timeframes are hidden
  { id: '1M', tf: 'D', from: (b) => lastT(b) - 31 * DAY },
  { id: '3M', tf: 'D', from: (b) => lastT(b) - 92 * DAY },
  { id: '6M', tf: 'D', from: (b) => lastT(b) - 183 * DAY },
  { id: 'YTD', tf: 'D', from: (b) => Date.UTC(new Date(lastT(b) * 1000).getUTCFullYear(), 0, 1) / 1000 },
  { id: '1Y', tf: 'D', from: (b) => lastT(b) - 366 * DAY },
  { id: '5Y', tf: 'W', from: (b) => lastT(b) - Math.round(5 * 365.25) * DAY },
  { id: 'All', tf: 'M', from: () => -Infinity },
];
function setRange(id) {
  const r = RANGES.find((x) => x.id === id);
  state.range = id;
  renderRanges();
  if (r.tf !== state.tf) setTf(r.tf, { keepRangeId: true });
  else applyVisibleRange();
}
function renderRanges() {
  for (const b of $$('[data-range]')) b.setAttribute('aria-pressed', String(b.dataset.range === state.range));
}
function setTf(tf, { keepRangeId = false } = {}) {
  state.tf = tf;
  settings.tf = tf;
  saveSettings();
  if (!keepRangeId) { state.range = null; renderRanges(); }
  for (const b of $$('[data-tf]')) b.setAttribute('aria-pressed', String(b.dataset.tf === tf));
  loadChart();
}

// ---------------------------------------------------------------- popovers & dialogs
let openMenu = null;
function closeMenu() {
  if (openMenu) { openMenu.el.hidden = true; openMenu.anchor?.setAttribute('aria-expanded', 'false'); openMenu = null; }
}
function showMenu(el, anchor, align = 'left') {
  closeMenu();
  el.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = el.offsetWidth;
  let left = align === 'right' ? r.right - w : r.left;
  left = Math.max(8, Math.min(window.innerWidth - w - 8, left));
  el.style.left = `${left}px`;
  el.style.top = `${Math.max(8, Math.min(r.bottom + 6, window.innerHeight - el.offsetHeight - 8))}px`; // a menu taller than the space scrolls
  anchor.setAttribute('aria-expanded', 'true');
  openMenu = { el, anchor };
}
document.addEventListener('pointerdown', (e) => {
  if (openMenu && !openMenu.el.contains(e.target) && !openMenu.anchor.contains(e.target)) closeMenu();
});

function renderListMenu(mode = 'menu') {
  const el = $('#listMenu');
  const cur = activeList();
  if (mode === 'new' || mode === 'rename') {
    el.innerHTML = `<form class="menu-form" id="listForm"><label for="listInput">${mode === 'new' ? 'New list name' : 'Rename list'}</label>
      <input id="listInput" maxlength="40" required value="${mode === 'rename' ? esc(cur.name) : ''}" placeholder="e.g. Breakouts">
      <div class="row"><button type="button" class="btn" data-cancel>Cancel</button><button class="btn primary">${mode === 'new' ? 'Create' : 'Save'}</button></div></form>`;
    $('#listInput').focus();
    $('#listInput').select();
    $('#listForm').onsubmit = (e) => {
      e.preventDefault();
      const name = $('#listInput').value.trim();
      if (!name) return;
      if (mode === 'new') {
        const id = Math.random().toString(36).slice(2, 9);
        state.lists.lists.push({ id, name, codes: [] });
        state.lists.active = id;
      } else {
        cur.name = name;
      }
      saveLists();
      closeMenu();
      renderWatchlist();
      pollQuotes();
    };
    el.querySelector('[data-cancel]').onclick = () => renderListMenu();
    return;
  }
  if (mode === 'delete') {
    el.innerHTML = `<div class="menu-form"><p>Delete <b>${esc(cur.name)}</b> and its ${cur.codes.length} symbols? This can't be undone.</p>
      <div class="row"><button class="btn" data-cancel>Keep it</button><button class="btn danger-fill" data-confirm>Delete list</button></div></div>`;
    el.querySelector('[data-cancel]').onclick = () => renderListMenu();
    el.querySelector('[data-confirm]').onclick = () => {
      state.lists.lists = state.lists.lists.filter((l) => l.id !== cur.id);
      state.lists.active = state.lists.lists[0].id;
      saveLists();
      closeMenu();
      renderWatchlist();
      pollQuotes();
    };
    return;
  }
  const item = (l) => `<button class="menu-item" data-list="${l.id}">${l.id === cur.id ? icon('check', 16) : '<span class="ic-gap"></span>'}<span>${esc(l.name)}</span><small>${l.codes.length}</small></button>`;
  el.innerHTML = `<div class="menu-h">Watchlists</div>
    ${state.lists.lists.map(item).join('')}
    ${state.bookLists.length ? `<div class="menu-sep"></div><div class="menu-h">Your books</div>${state.bookLists.map(item).join('')}` : ''}
    ${state.nextLists.length ? `<div class="menu-sep"></div><div class="menu-h">Coming up</div>${state.nextLists.map(item).join('')}` : ''}
    ${state.indexLists.length ? `<div class="menu-sep"></div><div class="menu-h">Indexes</div>${state.indexLists.map(item).join('')}` : ''}
    <div class="menu-sep"></div>
    ${isPhone() ? '' : `<button class="menu-item" data-act="density">${isDense(cur) ? icon('check', 16) : '<span class="ic-gap"></span>'}<span>Compact rows</span><small>this list</small></button>`}
    <button class="menu-item" data-act="new">${icon('plus', 16)}<span>New list</span></button>
    ${cur.readonly ? '' : `<button class="menu-item" data-act="rename"><span class="ic-gap"></span><span>Rename “${esc(cur.name)}”</span></button>`}
    ${!cur.readonly && state.lists.lists.length > 1 ? `<button class="menu-item danger" data-act="delete"><span class="ic-gap"></span><span>Delete “${esc(cur.name)}”</span></button>` : ''}`;
}
$('#listMenu').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.list) {
    if (state.lists.active !== b.dataset.list) $('#wlRows').scrollTop = 0;
    if (b.dataset.list === 'ext:books') { state.sort = { key: 'extc', dir: -1 }; loadExt(); }
    state.lists.active = b.dataset.list;
    saveLists();
    closeMenu();
    renderWatchlist();
    pollQuotes({ now: true });
  } else if (b.dataset.act === 'density') {
    closeMenu();
    toggleDensity();
  } else if (b.dataset.act) {
    renderListMenu(b.dataset.act);
  }
});

/** The lists paging steps through: your watchlists, then your book lists (not the indexes, Coming up or the movers). */
const pageLists = () => [...state.lists.lists, ...state.bookLists].filter((l) => l.codes.length && !l.ext);
/**
 * Page to the next (or, with -1, the previous) of your lists, biggest % change first: the phone's double tap on
 * Watchlist, and the ‹ › by the list's title (or [ and ]) on the desktop.
 */
function nextList(dir = 1) {
  const lists = pageLists();
  if (!lists.length) return;
  const i = lists.findIndex((l) => l.id === state.lists.active);
  // from an index or another list: the first of yours (or the last, going back)
  const next = lists[i < 0 ? (dir > 0 ? 0 : lists.length - 1) : (i + dir + lists.length) % lists.length];
  $('#wlRows').scrollTop = 0;
  state.lists.active = next.id;
  saveLists();
  state.sort = { key: 'chgp', dir: -1 };
  if (state.scan.view === 'scan') { state.scan.view = 'price'; store.set('scan', state.scan); } // the Chg% column on screen
  renderWatchlist();
  pollQuotes({ now: true });
  if (isPhone()) pageToast(`${next.name} · ${lists.indexOf(next) + 1} of ${lists.length}`); // the desktop's count is by the title
}
/** The desktop's ‹ 2 / 8 › by the list's title. */
function renderListPager() {
  const lists = pageLists();
  const i = lists.findIndex((l) => l.id === activeList().id);
  $('#wlPg').hidden = lists.length < 2;
  $('#wlPgN').textContent = i < 0 ? '' : `${i + 1} / ${lists.length}`;
}
/** One toast for paging: each new list replaces the last one's name. */
let pageToastEl = null;
function pageToast(text) {
  if (pageToastEl?.isConnected) pageToastEl.classList.add('out');
  toast(text, 1400);
  pageToastEl = $('#toasts').lastElementChild;
}

// Search
let searchMode = 'open';
let searchHits = [];
let searchIdx = 0;
let searchTimer = null;
let searchType = '';
function openSearch(mode, initial = '') {
  if (!state.provider) { openSettings('Connect a data source first.'); return; }
  searchMode = mode;
  closeMenu();
  const dlg = $('#searchDlg');
  $('#searchTitle').textContent = mode === 'add' ? `Add to ${activeList().name}` : 'Open a chart';
  $('#searchInput').value = initial;
  $('#searchAddHint').hidden = mode === 'add' || !!activeList().readonly;
  $('#searchHint').textContent = state.provider.kind === 'sample' ? 'Sample data: 8 symbols' : '';
  if (!dlg.open) dlg.showModal();
  $('#searchInput').focus();
  runSearch();
}
/** EODHD's answers, with an exact ticker first and US listings ahead of the same company elsewhere. */
function rankHits(hits, text) {
  const q = text.trim().toUpperCase();
  const score = (h) => (ticker(h.code).toUpperCase() === q ? 0 : 2) + (h.exchange === 'US' ? 0 : 1);
  return hits.map((h, i) => [h, i]).sort((a, b) => score(a[0]) - score(b[0]) || a[1] - b[1]).map(([h]) => h);
}
function runSearch() {
  clearTimeout(searchTimer);
  const text = $('#searchInput').value;
  $('#searchClear').hidden = !text;
  if (!text.trim()) {
    // nothing typed: your recent symbols
    searchHits = store.get('recent.' + state.provider.kind, []).map((code) => ({ ...metaOf(code), code, recent: true }));
    searchIdx = 0;
    renderSearch();
    return;
  }
  searchTimer = setTimeout(async () => {
    let hits;
    try {
      const opts = searchType === 'forex' ? { exchange: 'FOREX' } : searchType === 'crypto' ? { exchange: 'CC' } : searchType ? { type: searchType } : {};
      hits = await state.provider.search(text, opts);
      if (searchType && state.provider.kind === 'sample') hits = hits.filter((h) => (h.type || '').toLowerCase().includes(searchType));
    } catch (err) {
      searchHits = [];
      $('#searchList').innerHTML = `<div class="s-empty">${esc(err.message)}</div>`;
      return;
    }
    if ($('#searchInput').value !== text) return;
    searchHits = rankHits(hits, text);
    searchIdx = 0;
    renderSearch();
  }, state.provider.kind === 'sample' ? 0 : 220);
}
/** `text` with the typed part marked. */
function marked(text, q) {
  const t = String(text || '');
  const i = q ? t.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i < 0) return esc(t);
  return `${esc(t.slice(0, i))}<mark>${esc(t.slice(i, i + q.length))}</mark>${esc(t.slice(i + q.length))}`;
}
const EXCHANGE_LABEL = { US: 'US', CC: 'Crypto', FOREX: 'FX', INDX: 'Index', TO: 'Toronto', V: 'TSX-V', LSE: 'London', XETRA: 'Xetra', F: 'Frankfurt', PA: 'Paris', AS: 'Amsterdam', SW: 'Swiss', HK: 'Hong Kong', KO: 'Korea', NEO: 'Cboe CA', MX: 'Mexico', SA: 'São Paulo', AU: 'ASX', BE: 'Berlin', MU: 'Munich', STU: 'Stuttgart', DU: 'Düsseldorf', HM: 'Hamburg' };
function renderSearch() {
  const list = activeList();
  const q = $('#searchInput').value.trim();
  const canAdd = searchMode === 'open' && !list.readonly;
  const rows = searchHits.map((h, i) => {
    const inList = list.codes.includes(h.code);
    const ex = h.exchange || h.code.split('.').pop();
    const type = (h.type || '').replace('Common Stock', 'Stock');
    return `<div class="s-row${i === searchIdx ? ' on' : ''}" data-i="${i}" role="option" aria-selected="${i === searchIdx}">
      ${avatar(h.code)}
      <span class="s-id"><span class="s-tk">${marked(ticker(h.code), q)}</span><span class="s-name">${marked(h.name || '', q)}</span></span>
      <span class="s-type">${esc(type)}</span>
      <span class="s-ex${ex === 'US' ? ' us' : ''}" title="${esc(ex)}">${esc(EXCHANGE_LABEL[ex] || ex)}</span>
      ${canAdd ? (inList ? `<span class="s-in" title="In ${esc(list.name)}">${icon('check', 15)}</span>` : `<button class="s-add" data-add="${i}" title="Add to ${esc(list.name)}" aria-label="Add ${esc(ticker(h.code))} to ${esc(list.name)}">${icon('plus', 15)}</button>`) : '<span></span>'}
    </div>`;
  }).join('');
  const head = !q && searchHits.length ? '<div class="s-sec">Recent</div>' : '';
  $('#searchList').innerHTML = searchHits.length ? head + rows
    : `<div class="s-empty">${q ? `No matches for “${esc(q)}”${searchType ? ' in this type' : ''}.${searchType ? ' <button class="link" data-alltypes>Search all types</button>' : ''}` : 'Type a ticker like <b>NVDA</b> or a name like <b>Nvidia</b>. Codes such as <b>EURUSD.FOREX</b> or <b>BTC-USD.CC</b> open straight away with Enter.'}</div>`;
}
function chooseSearch(i, { add = searchMode === 'add' } = {}) {
  let hit = searchHits[i];
  if (!hit) {
    const code = normalizeCode($('#searchInput').value);
    if (!code || state.provider.kind === 'sample') return;
    hit = { code };
  }
  if (hit.name && !hit.recent) { state.meta[hit.code] = hit; store.set('meta', state.meta); }
  if (add) addToList(hit.code);
  $('#searchDlg').close();
  selectSymbol(hit.code);
}
$('#searchInput').addEventListener('input', runSearch);
$('#searchClear').addEventListener('click', () => { $('#searchInput').value = ''; $('#searchInput').focus(); runSearch(); });
$('#searchChips').addEventListener('click', (e) => {
  const b = e.target.closest('[data-type]');
  if (!b) return;
  searchType = b.dataset.type;
  for (const x of $$('#searchChips [data-type]')) x.classList.toggle('on', x === b);
  $('#searchInput').focus();
  runSearch();
});
$('#searchInput').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!searchHits.length) return;
    searchIdx = (searchIdx + (e.key === 'ArrowDown' ? 1 : -1) + searchHits.length) % searchHits.length;
    renderSearch();
    $('.s-row.on')?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    chooseSearch(searchIdx, e.shiftKey && !activeList().readonly ? { add: true } : undefined);
  }
});
$('#searchList').addEventListener('click', (e) => {
  if (e.target.closest('[data-alltypes]')) { $('#searchChips [data-type=""]').click(); return; }
  const add = e.target.closest('[data-add]');
  if (add) { chooseSearch(Number(add.dataset.add), { add: true }); return; }
  const row = e.target.closest('.s-row');
  if (row) chooseSearch(Number(row.dataset.i));
});
$('#searchList').addEventListener('mousemove', (e) => {
  const row = e.target.closest('.s-row');
  if (!row || Number(row.dataset.i) === searchIdx) return;
  searchIdx = Number(row.dataset.i);
  for (const r of $$('#searchList .s-row')) r.classList.toggle('on', r === row);
});
$('#searchDlg').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });

// Settings
// ---------------------------------------------------------------- API usage (Settings)
const WHY = {
  poll: 'Prices, each minute', refresh: 'Pull to refresh, list picked', sweep: 'S&P list prices', opened: 'A stock opened from search',
  sparks: '20-day lines', history: 'Chart history', intraday: 'Intraday charts', health: 'Market health', today: 'Today brief',
  ext: 'Pre-market, after hours and overnight', rs: 'RS ratings (once a day)', search: 'Symbol search', portfolio: 'Portfolio', '-': 'Other',
};
const ptHour = (iso) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric' }).format(new Date(iso)).replace(' ', '').toLowerCase();
async function loadUsage() {
  const el = $('#usageBody');
  if (state.provider?.kind !== 'eodhd') { el.innerHTML = '<p class="us-note">Only with EODHD through your relay.</p>'; return; }
  el.innerHTML = '<p class="us-note">Reading the relay’s meter…</p>';
  let data;
  try { data = await state.provider.get('/usage', { days: 2 }); } catch (err) { el.innerHTML = `<p class="us-note">${esc(err.message || String(err))}</p>`; return; }
  const day = new Date().toISOString().slice(0, 10); // EODHD's day: midnight to midnight GMT
  const rows = Object.entries(data.days?.[day] || {}).map(([k, [n, calls]]) => { const [h, c, why, ep, src] = k.split('|'); return { h, c, why, ep, src, n, calls }; });
  const sum = (f) => rows.filter(f).reduce((a, r) => a + r.calls, 0);
  const spent = sum((r) => r.src === 'eodhd');
  const saved = sum((r) => r.src === 'cache');
  const fmt = (n) => Math.round(n).toLocaleString('en-US');
  const reset = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' }).format(new Date(day + 'T23:59:59Z').getTime() + 1000).toLowerCase();
  const first = rows.map((r) => r.h).sort()[0];
  // by reason: phone, desktop and the cache
  const why = new Map();
  for (const r of rows) {
    const w = why.get(r.why) || { phone: 0, desktop: 0, other: 0, cache: 0 };
    if (r.src === 'cache') w.cache += r.calls; else w[r.c in w ? r.c : 'other'] += r.calls;
    why.set(r.why, w);
  }
  const list = [...why].map(([k, w]) => ({ k, ...w, all: w.phone + w.desktop + w.other })).sort((a, b) => b.all - a.all || b.cache - a.cache);
  // by hour (EODHD calls)
  const hours = Array.from({ length: 24 }, (_, i) => sum((r) => r.src === 'eodhd' && r.h === String(i).padStart(2, '0')));
  const top = Math.max(1, ...hours);
  const nowH = new Date().getUTCHours();
  const e = data.eodhd;
  el.innerHTML = `
    <div class="us-top">
      ${e ? `<div><small>EODHD’s count today</small><b>${fmt(e.used)}</b><span>of ${e.limit ? fmt(e.limit) : '?'} · resets ${reset} PT</span></div>` : ''}
      <div><small>Through the relay${first ? ` since ${ptHour(`${day}T${first}:00:00Z`)} PT` : ''}</small><b>${fmt(spent)}</b><span>${fmt(saved)} more answered from its cache</span></div>
    </div>
    <div class="us-hours" title="EODHD calls each hour today">${hours.map((v, i) => `<i class="${i === nowH ? 'now' : ''}" style="height:${Math.max(v ? 6 : 2, Math.round((v / top) * 100))}%" title="${ptHour(`${day}T${String(i).padStart(2, '0')}:00:00Z`)} PT: ${fmt(v)}"></i>`).join('')}</div>
    <div class="us-axis">${[0, 6, 12, 18].map((i) => `<span>${ptHour(`${day}T${String(i).padStart(2, '0')}:00:00Z`)}</span>`).join('')}</div>
    ${list.length ? `<table class="us-tbl"><thead><tr><th>Reason</th><th>Phone</th><th>Desktop</th><th title="Answered from the relay's cache: no EODHD call">Cached</th></tr></thead><tbody>
      ${list.map((r) => `<tr><td>${esc(WHY[r.k] || r.k)}</td><td>${r.phone ? fmt(r.phone) : '–'}</td><td>${r.desktop ? fmt(r.desktop) : '–'}</td><td>${r.cache ? fmt(r.cache) : '–'}</td></tr>`).join('')}
    </tbody></table>` : '<p class="us-note">Nothing counted yet today.</p>'}
    <p class="us-note">In EODHD’s units (a price is 1 a ticker). The relay counts from when it was last updated; EODHD’s own count is the one that matters. <button type="button" class="link" id="usageRefresh">Refresh</button></p>`;
  $('#usageRefresh').onclick = loadUsage;
}
$('#usageBox').addEventListener('toggle', () => { if ($('#usageBox').open) loadUsage(); });

function openSettings(message) {
  const f = $('#settingsForm');
  renderSyncInfo();
  f.source.value = settings.source;
  f.relayUrl.value = settings.relayUrl;
  f.accessKey.value = settings.accessKey;
  f.live.checked = settings.live !== false;
  f.tz.value = ['local', 'America/Los_Angeles', 'America/New_York', 'UTC'].includes(settings.tz) ? settings.tz : 'local';
  f.hollow.checked = settings.hollow !== false;
  f.showBases.checked = !!settings.showBases;
  f.showTight.checked = !!settings.showTight;
  f.look.value = settings.look || 'classic';
  f.accent.value = settings.accent || 'blue';
  f.ma1w.value = settings.maWeeks[0];
  f.ma2w.value = settings.maWeeks[1];
  f.volMa.value = settings.volMa;
  f.volHigh.value = settings.volHigh;
  f.volLow.value = settings.volLow;
  f.volLabels.checked = settings.volLabels !== false;
  f.breakouts.checked = settings.breakouts !== false;
  f.rs.checked = settings.rs !== false;
  f.rsMode.value = ['both', 'ibd', 'mansfield'].includes(settings.rsMode) ? settings.rsMode : 'both';
  $('#tzLocal').textContent = `This device (${localTz()})`;
  $('#settingsMsg').textContent = message || '';
  $('#settingsMsg').hidden = !message;
  $('#testResult').textContent = '';
  syncSourceFields();
  $('#settingsDlg').showModal();
}
function syncSourceFields() {
  const f = $('#settingsForm');
  $('#eodhdFields').disabled = f.source.value !== 'eodhd';
  $('#eodhdFields').classList.toggle('dim', f.source.value !== 'eodhd');
}
$('#settingsForm').addEventListener('change', (e) => { if (e.target.name === 'source') syncSourceFields(); });
$('#testBtn').addEventListener('click', async () => {
  const f = $('#settingsForm');
  const out = $('#testResult');
  out.className = 'test-result';
  out.textContent = 'Testing…';
  try {
    const p = new EodhdProvider({ url: f.relayUrl.value, key: f.accessKey.value });
    const [q] = await p.quotes(['SPY.US']);
    if (!q) throw new Error('The relay answered, but EODHD sent no quote for SPY.');
    out.className = 'test-result ok';
    out.textContent = `Connected. SPY ${fmtNum(q.price, 2)}, quote time ${fmtWhen(q.time)}.`;
  } catch (err) {
    out.className = 'test-result err';
    out.textContent = err.message;
  }
});
$('#settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.currentTarget;
  const before = JSON.stringify([settings.source, settings.relayUrl, settings.accessKey, settings.live]);
  settings.source = f.source.value;
  settings.relayUrl = f.relayUrl.value.trim();
  settings.accessKey = f.accessKey.value.trim();
  settings.live = f.live.checked;
  settings.tz = f.tz.value;
  settings.showBases = f.showBases.checked;
  settings.showTight = f.showTight.checked;
  settings.hollow = f.hollow.checked;
  settings.look = f.look.value;
  settings.accent = f.accent.value || 'blue';
  applyThemeSetting();
  candles.applyOptions(candleColors());
  settings.maWeeks = [clampInt(f.ma1w.value, 2, 104, settings.maWeeks[0]), clampInt(f.ma2w.value, 2, 104, settings.maWeeks[1])];
  settings.volMa = clampInt(f.volMa.value, 2, 200, settings.volMa);
  const num = (v, lo, hi, fb) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fb; };
  settings.volHigh = num(f.volHigh.value, 1, 10, settings.volHigh);
  settings.volLow = num(f.volLow.value, 0.05, 1, settings.volLow);
  settings.volLabels = f.volLabels.checked;
  settings.breakouts = f.breakouts.checked;
  settings.rs = f.rs.checked;
  settings.rsMode = f.rsMode.value;
  saveSettings();
  $('#settingsDlg').close();
  if (JSON.stringify([settings.source, settings.relayUrl, settings.accessKey, settings.live]) !== before) await startProvider();
  else { setBars(state.bars, { keepRange: true }); renderDetails(); renderWatchlist(); }
});
$('#settingsCancel').addEventListener('click', () => $('#settingsDlg').close());
const clampInt = (v, lo, hi, fb) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fb; };

// Toasts
function toast(text, ms = 3800) {
  const host = $('#toasts');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  host.append(el);
  setTimeout(() => el.classList.add('out'), ms);
  setTimeout(() => el.remove(), ms + 500);
}

// ---------------------------------------------------------------- wiring
function bindUI() {
  hydrateIcons();
  $('#tfGroup').addEventListener('click', (e) => { const b = e.target.closest('[data-tf]'); if (b) setTf(b.dataset.tf); });
  $('#wlPg').addEventListener('click', (e) => { const b = e.target.closest('[data-pg]'); if (b) nextList(+b.dataset.pg); });
  $('#rangeGroup').addEventListener('click', (e) => { const b = e.target.closest('[data-range]'); if (b) setRange(b.dataset.range); });
  $('#symBtn').addEventListener('click', () => openSearch('open'));
  $('#searchClose').addEventListener('click', () => $('#searchDlg').close());
  $('#addBtn').addEventListener('click', () => openSearch('add'));
  $('#listBtn').addEventListener('click', (e) => {
    if (!state.lists) { openSettings('Connect a data source first.'); return; }
    if (openMenu?.anchor === e.currentTarget) { closeMenu(); return; }
    renderListMenu();
    showMenu($('#listMenu'), e.currentTarget);
  });
  $('#wlRows').addEventListener('scroll', onListScroll, { passive: true });
  bindScanBar();
  bindPager();
  bindToday();
  bindHeat();
  bindPalette();
  bindSplitGrip();
  bindPortfolio();
  bindPhoneSheet();
  bindEarnWeek();
  bindNews();
  bindQuickSearch();
  bindPosTrend();
  bindRowSwipe();
  bindFillPin();
  setTimeout(tidyStorage, 60e3);
  snapTimer = setTimeout(snapTick, 15e3);
  // Studio: the list's filters fold behind one button that counts those on
  const countFilters = () => {
    const n = $$('#wlFilter .fchip[data-f][aria-pressed="true"]').length + ($('#wlSector').value && !$('#wlSector').hidden ? 1 : 0);
    $('#filterN').textContent = n ? String(n) : '';
    $('#filterBtn').classList.toggle('on', n > 0);
  };
  new MutationObserver(countFilters).observe($('#wlFilter'), { subtree: true, attributes: true, attributeFilter: ['aria-pressed', 'hidden'] });
  $('#wlSector').addEventListener('change', countFilters);
  $('#filterBtn').addEventListener('click', () => {
    const open = $('#wlFilter').classList.toggle('open');
    $('#filterBtn').setAttribute('aria-expanded', String(open));
    requestAnimationFrame(() => $('#wlRows').dispatchEvent(new Event('scroll')));
  });
  countFilters();
  $('#dtBtn').addEventListener('click', () => toggleDetails());
  $('#lgStory').addEventListener('click', () => (isPhone() ? document.querySelector('.m-tabbar [data-tab="details"]')?.click() : toggleDetails(true)));
  $('#dtClose').addEventListener('click', () => toggleDetails(false));
  // a click or tap anywhere outside the details closes them (not on their own button, a dialog or menu over them, or
  // a chart N marker, which opens them at its day)
  document.addEventListener('pointerdown', (e) => {
    if (!$('#app').classList.contains('dt-open')) return;
    const t = e.target;
    if (!(t instanceof Element) || t.closest('#details, #dtBtn, #dtClose, #lgStory, dialog, .menu, .toast')) return;
    if (t.closest('#chart')) {
      const r = $('#chart').getBoundingClientRect();
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      if ([...earningsMarks.newsSpots, ...earningsMarks.fillSpots].some((s) => Math.abs(x - s.x) <= 14 && Math.abs(y - s.y) <= 14)) return;
    }
    toggleDetails(false);
  }, true);
  document.addEventListener('keydown', (e) => {
    if (!studio() || e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || document.querySelector('dialog[open]')) return;
    if (e.key === 'i' || e.key === 'I') { e.preventDefault(); e.stopImmediatePropagation(); toggleDetails(); }
    else if (e.key === 'Escape' && $('#app').classList.contains('dt-open')) { e.stopImmediatePropagation(); toggleDetails(false); }
  }, true);
  document.addEventListener('chartdesk:pattern', (e) => togglePattern(e.detail));
  window.chartDeskPatterns = () => ({ bases: !!settings.showBases, tight: !!settings.showTight });
  // the phone: pull a list or Today down to refresh
  pullToRefresh($('#wlRows'), () => Promise.all([pollQuotes(), loadExt()]), 'list');
  pullToRefresh($('#todayScreenBody'), () => loadToday(), 'today');
  $('#viewsBtn').addEventListener('click', (e) => {
    if (openMenu?.anchor === e.currentTarget) { closeMenu(); return; }
    const item = (id, label, sub) => ($(id).hidden ? '' : `<button class="menu-item" data-view="${id}"><span>${label}</span><small>${sub}</small></button>`);
    $('#viewsMenu').innerHTML = item('#todayBtn', 'Today', 'the morning brief') + item('#pfBtn', 'Portfolio', 'books vs SPY')
      + item('#heatBtn', 'Heatmap', 'sectors and groups') + item('#earnBtn', 'Earnings', 'this week and next') + item('#newsBtn', 'News', 'your holdings and list') + '<div class="menu-sep"></div><button class="menu-item" data-view="#cmdBtn"><span>Everything else</span><small>⌘K</small></button>';
    showMenu($('#viewsMenu'), e.currentTarget, 'right');
  });
  $('#viewsMenu').addEventListener('click', (e) => {
    const b = e.target.closest('[data-view]');
    if (!b) return;
    closeMenu();
    $(b.dataset.view).click();
  });
  $('#mktHealth').addEventListener('click', (e) => {
    if (openMenu?.anchor === e.currentTarget) { closeMenu(); return; }
    renderHealthMenu();
    showMenu($('#healthMenu'), e.currentTarget);
  });
  $('#wlRows').addEventListener('click', (e) => {
    const rm = e.target.closest('[data-remove]');
    if (rm) { e.stopPropagation(); removeFromList(rm.dataset.remove); return; }
    const row = e.target.closest('.wl-row');
    if (row) selectSymbol(row.dataset.code, { fromList: true });
  });
  $('.wl-cols').addEventListener('click', (e) => {
    const h = e.target.closest('[data-sort]');
    if (!h) return;
    const k = h.dataset.sort;
    if (state.sort.key !== k) state.sort = { key: k, dir: k === 'sym' ? 1 : -1 };
    else if ((k === 'sym' && state.sort.dir === 1) || (k !== 'sym' && state.sort.dir === -1)) state.sort.dir *= -1;
    else state.sort = { key: null, dir: -1 };
    renderWatchlist();
  });
  $('.toolrail').addEventListener('click', (e) => {
    const t = e.target.closest('[data-tool]');
    if (t) drawings.setMode(drawings.mode === t.dataset.tool && t.dataset.tool !== 'cursor' ? 'cursor' : t.dataset.tool);
  });
  $('#magnetBtn').addEventListener('click', () => { drawings.setMagnet(!drawings.magnet); renderTools(); });
  $('#hideBtn').addEventListener('click', () => { drawings.setHidden(!drawings.hidden); renderTools(); });
  $('#lockBtn').addEventListener('click', () => toggleLockAll());
  document.addEventListener('chartdesk:lockall', () => toggleLockAll());
  window.chartDeskLocks = () => ({ all: drawings.allLocked(), any: drawings.count() > 0 });
  $('#clearBtn').addEventListener('click', (e) => {
    const n = drawings.count();
    const el = $('#clearMenu');
    el.innerHTML = n
      ? `<div class="menu-form"><p>Delete all ${n} drawing${n === 1 ? '' : 's'} on <b>${esc(ticker(state.code))}</b>? Undo brings them back.</p>
        <div class="row"><button class="btn" data-cancel>Keep</button><button class="btn danger-fill" data-confirm>Delete all</button></div></div>`
      : `<div class="menu-form"><p>No drawings on ${esc(ticker(state.code))} yet.</p></div>`;
    showMenu(el, e.currentTarget);
    el.querySelector('[data-cancel]')?.addEventListener('click', closeMenu);
    el.querySelector('[data-confirm]')?.addEventListener('click', () => { drawings.clearAll(); closeMenu(); });
  });
  $('#selBar').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.color) drawings.updateSelected({ color: b.dataset.color });
    else if ('style' in b.dataset) drawings.updateSelected({ style: drawings.item(drawings.sel).style === 'dashed' ? 'solid' : 'dashed' });
    else if ('extend' in b.dataset) drawings.updateSelected({ extend: !drawings.item(drawings.sel).extend });
    else if ('lock' in b.dataset) { drawings.updateSelected({ locked: !drawings.item(drawings.sel).locked }); renderTools(); }
    else if ('delete' in b.dataset) drawings.deleteSelected();
  });
  $('#lgMas').addEventListener('click', (e) => {
    const pat = e.target.closest('[data-pat]');
    if (pat) { togglePattern(pat.dataset.pat); return; }
    if (e.target.closest('[data-booklines]')) {
      settings.bookLines = !settings.bookLines;
      saveSettings();
      renderBookOverlay();
      updateLegend(null);
      return;
    }
    const b = e.target.closest('[data-ma]');
    if (!b) return;
    const j = Number(b.dataset.ma);
    state.maHidden[j] = !state.maHidden[j];
    setBars(state.bars, { keepRange: true });
  });
  $('#undoBtn').addEventListener('click', () => drawings.undo());
  $('#syncBtn').addEventListener('click', () => loadBook({ fresh: true }));
  const setSelPrice = (input) => {
    const v = parsePrice(input.value);
    const item = drawings.item(drawings.sel);
    if (v == null || !item) { if (item) input.value = item.p.toFixed(precisionOf(state.code, item.p)); return; }
    if (v !== item.p) drawings.updateSelected({ p: v });
  };
  $('#selBar').addEventListener('keydown', (e) => {
    if (e.target.id !== 'selPrice') return;
    if (e.key === 'Enter') { e.preventDefault(); setSelPrice(e.target); }
    if (e.key === 'Escape') { e.target.blur(); drawings.cancel(); }
  });
  $('#selBar').addEventListener('change', (e) => { if (e.target.id === 'selPrice') setSelPrice(e.target); });
  $('#levelBox').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = parsePrice($('#levelInput').value);
    if (v == null) { $('#levelMsg').textContent = 'Type a price, like 412.50'; return; }
    drawings.addLevel(v);
  });
  $('#levelInput').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); drawings.cancel(); } });
  $('#chart').addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const el = $('#ctxMenu');
    el.innerHTML = `<button class="menu-item" data-ctx="price"><span>Reset price scale</span><small>double-click axis</small></button>
      <button class="menu-item" data-ctx="chart"><span>Reset chart</span><small>Alt+R</small></button>`;
    closeMenu();
    el.hidden = false;
    el.style.left = `${Math.max(8, Math.min(window.innerWidth - el.offsetWidth - 8, e.clientX))}px`;
    el.style.top = `${Math.max(8, Math.min(window.innerHeight - el.offsetHeight - 8, e.clientY))}px`;
    openMenu = { el, anchor: el };
  });
  $('#ctxMenu').addEventListener('click', (e) => {
    const b = e.target.closest('[data-ctx]');
    if (!b) return;
    if (b.dataset.ctx === 'price') resetPriceScale(); else resetChart();
    closeMenu();
  });
  $('#details').addEventListener('click', (e) => {
    const b = e.target.closest('[data-perf]');
    if (!b) return;
    settings.perfMode = b.dataset.perf;
    saveSettings();
    renderDetails();
  });
  $('#cmpBtn').addEventListener('click', () => {
    settings.compare = !settings.compare;
    saveSettings();
    applyCompare();
  });
  $('#themeBtn').addEventListener('click', () => {
    settings.theme = { auto: 'light', light: 'dark', dark: 'auto' }[settings.theme] || 'auto';
    saveSettings();
    applyThemeSetting();
  });
  $('#settingsBtn').addEventListener('click', () => openSettings());
  $('#panelBtn').addEventListener('click', togglePanel);
  bindPanelGrip();
  $('#scrim').addEventListener('click', togglePanel);
  $('#adjBtn').addEventListener('click', () => {
    settings.adj = !settings.adj;
    saveSettings();
    $('#adjBtn').setAttribute('aria-pressed', String(settings.adj));
    loadChart();
    loadDetails();
  });
  $('#adjBtn').setAttribute('aria-pressed', String(settings.adj));
  // the 15-minute chart's extended hours: shown and shaded, or the regular session alone
  $('#extBtn').setAttribute('aria-pressed', String(settings.extHours !== false));
  $('#extBtn').addEventListener('click', () => {
    settings.extHours = settings.extHours === false;
    TIMEFRAMES['15m'].rth = settings.extHours === false;
    saveSettings();
    $('#extBtn').setAttribute('aria-pressed', String(settings.extHours));
    loadChart();
  });
  for (const b of $$('[data-tf]')) b.setAttribute('aria-pressed', String(b.dataset.tf === state.tf));

  // Theme changes from the system or the host page.
  const rethemeSoon = () => requestAnimationFrame(() => { themeChart(); renderSelBar(drawings.sel ? { type: drawings.sel.type, item: drawings.item(drawings.sel) } : null); });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', rethemeSoon);
  new MutationObserver(rethemeSoon).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-look', 'data-accent'] });
  new MutationObserver(() => { if (!studio() && TIMEFRAMES[state.tf]?.src === '15a') setTf('D'); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-look'] }); // 15m is Studio's

  document.addEventListener('keydown', onKey);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && !$('#cmdDlg').open && state.provider
      && (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || document.querySelector('dialog[open]'))) {
      e.preventDefault();
      for (const d of $$('dialog[open]')) d.close();
      openPalette();
    }
  });
  setInterval(tickClock, 1000);
  tickClock();
}
/** The side panel's width: 280 px up to 40% of the window, dragged on its inner edge; double-click resets it. */
const PANEL_MIN = 280;
const panelMax = () => Math.max(PANEL_MIN, Math.round(window.innerWidth * 0.4));
function setPanelWidth(w, save = false) {
  const px = Math.round(Math.max(PANEL_MIN, Math.min(panelMax(), w)));
  $('#app').style.setProperty('--panel-w', `${px}px`);
  if (save) { settings.panelW = px; saveSettings(); }
}
/**
 * The list's share of the panel's height (0.15 to 0.85), set by dragging the handle between the list and Details;
 * null leaves it to fit its rows (the default). Kept on this device.
 */
function setSplit(frac, save = false) {
  const panel = $('#panel');
  if (frac == null) {
    panel.style.removeProperty('--wl-h');
    panel.classList.remove('split-set');
  } else {
    frac = Math.max(0.15, Math.min(0.85, frac));
    panel.style.setProperty('--wl-h', `${(frac * 100).toFixed(2)}%`);
    panel.classList.add('split-set');
  }
  if (save) { settings.splitFrac = frac; saveSettings(); }
  // the list draws only the rows on screen: let it measure again
  if (!state.lists) return; // at start-up, before the lists exist
  requestAnimationFrame(() => $('#wlRows').dispatchEvent(new Event('scroll')));
  renderWatchlist();
}
function bindSplitGrip() {
  const grip = $('#splitGrip');
  const panel = $('#panel');
  if (settings.splitFrac != null) setSplit(settings.splitFrac);
  const fracAt = (y) => {
    const r = panel.getBoundingClientRect();
    const top = $('.wl').getBoundingClientRect().top;
    return (y - top) / (r.bottom - top);
  };
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing-v');
    let last = null;
    const move = (ev) => { last = fracAt(ev.clientY); setSplit(last); };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      document.body.classList.remove('resizing-v');
      if (last != null) setSplit(last, true);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
  });
  grip.addEventListener('dblclick', () => setSplit(null, true));
  grip.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const now = settings.splitFrac ?? $('.wl').getBoundingClientRect().height / panel.getBoundingClientRect().height;
    setSplit(now + (e.key === 'ArrowUp' ? -0.05 : 0.05), true);
  });
}
function bindPanelGrip() {
  const grip = $('#panelGrip');
  setPanelWidth(settings.panelW || 344);
  window.addEventListener('resize', () => setPanelWidth(settings.panelW || 344));
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing');
    const right = $('#panel').getBoundingClientRect().right;
    const move = (ev) => setPanelWidth(right - ev.clientX);
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      document.body.classList.remove('resizing');
      setPanelWidth($('#panel').getBoundingClientRect().width, true);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
  });
  grip.addEventListener('dblclick', () => setPanelWidth(344, true));
  grip.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    setPanelWidth((settings.panelW || 344) + (e.key === 'ArrowLeft' ? 24 : -24), true);
  });
}
function togglePanel() {
  const app = $('#app');
  if (matchMedia('(max-width: 900px)').matches) {
    app.classList.toggle('panel-open');
  } else {
    settings.panel = !settings.panel;
    saveSettings();
    app.classList.toggle('panel-hidden', !settings.panel);
  }
  $('#panelBtn').setAttribute('aria-pressed', String(app.classList.contains('panel-open') || (!matchMedia('(max-width: 900px)').matches && settings.panel)));
}
function tickClock() {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tzName(), hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });
  $('#clock').textContent = f.format(new Date());
}
function onKey(e) {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
  if (document.querySelector('dialog[open]')) return;
  if (e.key === 'Escape') { closeMenu(); drawings.cancel(); return; }
  if (typing || !state.provider) return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); drawings.undo(); return; }
  if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); return; }
  if (e.altKey && !mod) {
    if (e.code === 'KeyR') { e.preventDefault(); resetChart(); return; }
    const map = { KeyT: 'trend', KeyH: 'hline', KeyM: 'measure' };
    if (map[e.code]) { e.preventDefault(); drawings.setMode(map[e.code]); }
    return;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && drawings.sel) { e.preventDefault(); drawings.deleteSelected(); return; }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); moveSelection(e.key === 'ArrowDown' ? 1 : -1); return; }
  if (!mod && (e.key === '[' || e.key === ']')) { e.preventDefault(); nextList(e.key === ']' ? 1 : -1); return; }
  if (!mod && /^[a-z0-9]$/i.test(e.key)) { e.preventDefault(); openSearch('open', e.key.toUpperCase()); }
}

// ---------------------------------------------------------------- start
async function startProvider() {
  clearTimeout(pollTimer);
  clearTimeout(bookTimer);
  state.book = null;
  state.bookLists = [];
  state.next = null;
  state.nextLists = [];
  state.indexLists = [];
  state.live?.stop();
  state.live = null;
  if (settings.source === 'eodhd' && !settings.accessKey) {
    showMsg('Enter your relay access key in Settings to load prices.', 'error');
    openSettings('Enter the access key you set for the relay (CHARTS_ACCESS_KEY) to load prices.');
    return;
  }
  state.quotes.clear();
  state.srcError = null;
  let prov;
  try {
    prov = settings.source === 'eodhd'
      ? await new EodhdProvider({ url: settings.relayUrl, key: settings.accessKey }).init()
      : await new SampleProvider().init();
  } catch (err) {
    showMsg(err.message, 'error');
    openSettings(err.message);
    return;
  }
  state.provider = prov;
  state.providerMeta = prov.meta();
  // your setup from the relay (settings, watchlists, drawings, filters) before the page builds on it
  if (prov.kind === 'eodhd') {
    const changed = await startSync({ get: (path) => prov.get(path), post: (path, body, k) => prov.post(path, body, k) }, (keys) => applySynced(keys));
    if (prov !== state.provider) return;
    applySynced(changed, { initial: true });
  }
  loadLists();
  if (prov.kind === 'eodhd' && settings.live) {
    state.live = new LiveFeed({ base: prov.base, key: settings.accessKey, onTrade, onStatus: onLiveStatus });
  }
  const remembered = store.get('code.' + prov.kind, null);
  const codes = activeList().codes;
  renderWatchlist();
  await selectSymbol(remembered || codes[0] || (prov.kind === 'sample' ? 'AAPL.US' : 'SPY.US'));
  pollQuotes();
  loadBook();
  loadEarnings();
  loadIndexes();
  loadRsScores();
  loadHealth();
  loadExt();
}

/** The deployed site's config.json names its relay, so you only enter the access key. */
async function loadSiteConfig() {
  try {
    const r = await fetch('config.json', { cache: 'no-store' });
    if (!r.ok) return;
    const cfg = await r.json();
    if (cfg.relayUrl && !saved.relayUrl) settings.relayUrl = cfg.relayUrl;
    if (cfg.relayUrl && !saved.source) settings.source = 'eodhd';
  } catch { /* no config: local copy or preview */ }
}

async function boot() {
  await loadSiteConfig();
  applyThemeSetting();
  if (!settings.panel) $('#app').classList.add('panel-hidden');
  $('#panelBtn').setAttribute('aria-pressed', String(settings.panel));
  if (!LC) {
    showMsg("The chart library didn't load. Check your connection and reload the page.", 'error');
    return;
  }
  initMobile({ resizePanes: () => sizePanes(), showToday: () => loadToday(), nextList });
  createChart();
  bindUI();
  renderTools('cursor');
  $('#undoBtn').disabled = true;
  await startProvider();
}
boot();
