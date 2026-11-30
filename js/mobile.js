// Chart Desk on a phone: a tab bar (Chart, Watchlist, Details, More), sheets for drawing tools and settings, the
// install hint, and the service worker that lets it open like an app from the Home Screen. Everything here works by
// adding elements and classes and by pressing the desktop page's own (hidden) buttons, so app.js needs only one call.

const $ = (s, el = document) => el.querySelector(s);
const PHONE = '(max-width: 640px)';
const STORE = 'charts.mobile.';
const get = (k, d) => { try { const v = localStorage.getItem(STORE + k); return v == null ? d : JSON.parse(v); } catch { return d; } };
const put = (k, v) => { try { localStorage.setItem(STORE + k, JSON.stringify(v)); } catch { /* private mode */ } };

const svg = (paths, size = 24) => `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICON = {
  chart: '<path d="M7 4v4M7 16v4M17 3v3M17 14v4"/><rect x="5" y="8" width="4" height="8" rx="1"/><rect x="15" y="6" width="4" height="8" rx="1"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1.2"/><circle cx="4.5" cy="12" r="1.2"/><circle cx="4.5" cy="18" r="1.2"/>',
  details: '<rect x="4" y="3.5" width="16" height="17" rx="3"/><path d="M8 8.5h8M8 12h8M8 15.5h5"/>',
  today: '<rect x="4" y="5" width="16" height="15" rx="3"/><path d="M4 10h16M8.5 3v4M15.5 3v4"/><path d="m9 15 2 2 4-4"/>',
  heat: '<rect x="3.5" y="4" width="17" height="16" rx="2.5"/><path d="M11 4v16M11 12h9.5M15.5 12v8"/>',
  more: '<circle cx="5.5" cy="12" r="1.5" fill="currentColor"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><circle cx="18.5" cy="12" r="1.5" fill="currentColor"/>',
  pencil: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
  hline: '<path d="M3 12h18"/><circle cx="12" cy="12" r="2.2"/>',
  trend: '<path d="M5 19 19 5"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="5" r="2"/>',
  ruler: '<path d="M3.5 16.5 16.5 3.5l4 4-13 13z"/><path d="m7.5 12.5 2 2M10.5 9.5l1.5 1.5M13.5 6.5l2 2"/>',
  hand: '<path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V12M11 11V4.5a1.5 1.5 0 0 1 3 0V12M14 11.5V6a1.5 1.5 0 0 1 3 0v7c0 4-2.5 7-6.5 7-2.5 0-4-1.2-5.3-3.2L3.6 13.6a1.5 1.5 0 0 1 2.4-1.7L8 14"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
  magnet: '<path d="M5 4h4.5v7.5a2.5 2.5 0 0 0 5 0V4H19v7.5a7 7 0 0 1-14 0z"/><path d="M5 8h4.5M14.5 8H19"/>',
  trash: '<path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13"/>',
  lock: '<rect x="5" y="11" width="14" height="9.5" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  theme: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17a8.5 8.5 0 0 0 0-17z" fill="currentColor" stroke="none"/>',
  share: '<path d="M12 15V3.5M8 7l4-4 4 4"/><path d="M6 11H5v9.5h14V11h-1"/>',
  compare: '<path d="M3 17l6-6 4 4 8-8"/><path d="M3 20h18" opacity=".45"/>',
};

const TABS = [['today', 'Today'], ['chart', 'Chart'], ['list', 'Watchlist'], ['details', 'Details'], ['more', 'More']];
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const press = (sel) => { const b = $(sel); if (b && !b.disabled) b.click(); };

let app;
let tab = 'chart';
let hooks = {};

function setTab(next) {
  if (next === 'more') { openMore(); return; }
  tab = next;
  put('tab', tab);
  app.classList.remove('m-today', 'm-chart', 'm-list', 'm-details', 'm-dsheet');
  app.classList.add('m-' + tab);
  for (const b of document.querySelectorAll('.m-tabbar [data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
  // the list draws only the rows on screen: let it measure itself now that it's showing
  if (tab === 'list') requestAnimationFrame(() => $('#wlRows')?.dispatchEvent(new Event('scroll')));
  if (tab === 'today') hooks.showToday?.();
  // the chart had no size while hidden: once it has its size back, give the price, volume and RS panes theirs
  if (tab === 'chart') {
    for (const ms of [80, 350]) setTimeout(() => { try { if ($('#chart')?.clientHeight) hooks.resizePanes?.(); } catch { /* the chart isn't up yet */ } }, ms);
  }
}

/** A bottom sheet of actions: [{ icon, label, sub, run, on, danger }] or a heading string. */
function sheet(title, items) {
  closeSheet();
  const scrim = document.createElement('div');
  scrim.className = 'm-scrim';
  const el = document.createElement('div');
  el.className = 'm-sheet';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', title);
  el.innerHTML = `<div class="m-grab"></div><div class="m-sheet-h">${title}</div>` + items.map((it, i) => (typeof it === 'string'
    ? `<div class="m-sheet-sec">${it}</div>`
    : `<button class="m-item${it.danger ? ' danger' : ''}${it.on ? ' on' : ''}" data-i="${i}">${svg(ICON[it.icon] || '', 22)}<span class="m-item-t">${it.label}${it.sub ? `<small>${it.sub}</small>` : ''}</span>${it.on ? '<span class="m-check">On</span>' : ''}</button>`)).join('')
    + '<button class="m-cancel">Cancel</button>';
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-i]');
    if (b) { closeSheet(); items[Number(b.dataset.i)].run?.(); return; }
    if (e.target.closest('.m-cancel')) closeSheet();
  });
  scrim.addEventListener('click', closeSheet);
  document.body.append(scrim, el);
  requestAnimationFrame(() => { scrim.classList.add('in'); el.classList.add('in'); });
}
function closeSheet() {
  for (const n of document.querySelectorAll('.m-scrim, .m-sheet')) {
    n.classList.remove('in');
    setTimeout(() => n.remove(), 220);
  }
}

function openDraw() {
  const mode = $('#chart')?.dataset.mode || 'cursor';
  const magnet = $('#magnetBtn')?.getAttribute('aria-pressed') === 'true';
  sheet('Draw', [
    { icon: 'hline', label: 'Line at a price', sub: 'Type the price, or tap the chart', on: mode === 'hline', run: () => press('[data-tool="hline"]') },
    { icon: 'trend', label: 'Trend line', sub: 'Tap two points', on: mode === 'trend', run: () => press('[data-tool="trend"]') },
    { icon: 'ruler', label: 'Measure', sub: 'Tap two points', on: mode === 'measure', run: () => press('[data-tool="measure"]') },
    { icon: 'hand', label: 'Pan and zoom', sub: 'Drag and pinch the chart', on: mode === 'cursor', run: () => press('[data-tool="cursor"]') },
    'Patterns (daily and weekly)',
    { icon: 'chart', label: 'Bases and pivots', sub: 'Flat, cup, cup with handle; the buy point', on: !!window.chartDeskPatterns?.().bases, run: () => document.dispatchEvent(new CustomEvent('chartdesk:pattern', { detail: 'showBases' })) },
    { icon: 'details', label: 'Tightness', sub: 'Inside bars, tight closes, volume dry-up, 3WT', on: !!window.chartDeskPatterns?.().tight, run: () => document.dispatchEvent(new CustomEvent('chartdesk:pattern', { detail: 'showTight' })) },
    'More',
    ...(window.chartDeskLocks?.().any ? [{ icon: 'lock', label: 'Lock lines on this chart', sub: 'Pan and zoom without moving them; tap a line to unlock it', on: window.chartDeskLocks().all, run: () => document.dispatchEvent(new CustomEvent('chartdesk:lockall')) }] : []),
    { icon: 'magnet', label: 'Magnet', sub: 'Snap to open, high, low and close', on: magnet, run: () => press('#magnetBtn') },
    { icon: 'undo', label: 'Undo', run: () => press('#undoBtn') },
    { icon: 'trash', label: 'Delete drawings on this symbol', danger: true, run: () => press('#clearBtn') },
  ]);
}

function openMore() {
  const cmpOn = $('#cmpBtn')?.getAttribute('aria-pressed') === 'true';
  const themeTitle = $('#themeBtn')?.title || 'Theme';
  sheet('More', [
    { icon: 'compare', label: $('#cmpBtn')?.textContent?.trim() ? `Compare ${$('#cmpBtn').textContent.trim()}` : 'Compare with SPY', on: cmpOn, run: () => press('#cmpBtn') },
    { icon: 'theme', label: themeTitle.replace('Theme: ', 'Theme: '), sub: 'Tap to switch: system, light, dark', run: () => { press('#themeBtn'); setTimeout(openMore, 240); } },
    { icon: 'more', label: 'Command', sub: 'Jump to a symbol, list or setting', run: () => $('#cmdBtn')?.click() },
    { icon: 'compare', label: 'Portfolio', sub: 'Your books vs SPY: curve, drawdown, win rate', run: () => $('#pfBtn')?.click() },
    { icon: 'heat', label: 'Sector heatmap', sub: 'S&P 500 and 400 by sector: change or RS', run: () => $('#heatBtn')?.click() },
    { icon: 'details', label: 'Earnings this week', sub: 'Your holdings and lists: dates, position, past beats', run: () => document.dispatchEvent(new CustomEvent('chartdesk:earnings')) },
    { icon: 'gear', label: 'Settings', sub: 'Data, live prices, averages, volume, RS', run: () => press('#settingsBtn') },
    ...(!isStandalone() ? [{ icon: 'share', label: 'Install on this iPhone', sub: 'Share, then Add to Home Screen', run: showInstallHelp }] : []),
  ]);
}

function showInstallHelp() {
  sheet('Install Chart Desk', [
    'In Safari',
    { icon: 'share', label: '1. Tap Share', sub: 'The square with an arrow, in the toolbar' },
    { icon: 'details', label: '2. Add to Home Screen', sub: 'Scroll the list if you don’t see it' },
    { icon: 'chart', label: '3. Open Chart Desk from the Home Screen', sub: 'Full screen, like an app, signed in with your key' },
  ]);
}

function installHint() {
  if (!isIOS() || isStandalone() || get('hintDone', false)) return;
  const el = document.createElement('div');
  el.className = 'm-hint';
  el.innerHTML = `${svg(ICON.share, 18)}<span>Install: tap <b>Share</b>, then <b>Add to Home Screen</b></span><button aria-label="Dismiss">×</button>`;
  el.querySelector('button').addEventListener('click', () => { put('hintDone', true); el.remove(); });
  document.body.append(el);
}

function registerWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol !== 'https:' && location.hostname !== 'localhost') return;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    // back from the background (an app on the Home Screen is often resumed, not opened): look for a new version
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
  }).catch(() => { /* the page works without it */ });
}

/** Called once by app.js after the chart and controls exist. */
export function initMobile(h = {}) {
  hooks = h;
  registerWorker();
  app = $('#app');
  if (!app) return;
  if (isStandalone()) document.documentElement.classList.add('standalone');
  // iOS 26 Home Screen apps can report a viewport shorter than the screen, leaving a gap under the tab bar:
  // in portrait, size the app to the screen itself
  const fit = () => {
    if (!isStandalone()) return;
    const portrait = window.matchMedia('(orientation: portrait)').matches;
    const full = portrait ? Math.max(screen.height, screen.width) : Math.min(screen.height, screen.width);
    const inner = Math.max(window.innerHeight, document.documentElement.clientHeight);
    // only the iOS gap (the safe areas, under about 140 pt); anything bigger is a real, shorter window
    const h = full > inner && full - inner <= 140 ? full : inner;
    document.documentElement.style.setProperty('--app-h', `${h}px`);
  };
  fit();
  window.addEventListener('resize', fit);
  window.addEventListener('orientationchange', () => setTimeout(fit, 300));

  // the tab bar
  const bar = document.createElement('nav');
  bar.className = 'm-tabbar';
  bar.setAttribute('role', 'tablist');
  bar.innerHTML = TABS.map(([id, label]) => `<button data-tab="${id}" role="tab" aria-selected="false">${svg(ICON[id], 25)}<span>${label}</span></button>`).join('');
  // a double tap on Watchlist: the next of your lists, biggest gainers first
  let lastListTap = 0;
  bar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (!b) return;
    const was = tab;
    setTab(b.dataset.tab);
    if (b.dataset.tab !== 'list') return;
    if (was === 'list' && Date.now() - lastListTap < 400) { lastListTap = 0; hooks.nextList?.(); } else lastListTap = Date.now();
  });
  document.body.append(bar);

  // the drawing button on the chart
  const fab = document.createElement('button');
  fab.className = 'm-fab';
  fab.setAttribute('aria-label', 'Drawing tools');
  fab.innerHTML = svg(ICON.pencil, 22);
  fab.addEventListener('click', openDraw);
  $('.topbar')?.append(fab);
  // show which tool is on: the chart host carries data-mode
  const host = $('#chart');
  if (host) new MutationObserver(() => fab.classList.toggle('on', host.dataset.mode && host.dataset.mode !== 'cursor')).observe(host, { attributes: true, attributeFilter: ['data-mode'] });

  // a stock tapped on the Today screen opens its chart
  document.addEventListener('chartdesk:open', () => { if (window.matchMedia(PHONE).matches) setTab('chart'); });
  document.addEventListener('chartdesk:list', () => { if (window.matchMedia(PHONE).matches) setTab('list'); });
  // a row tapped in the list, or a symbol picked in search, opens its chart
  $('#wlRows')?.addEventListener('click', (e) => {
    if (!window.matchMedia(PHONE).matches || e.target.closest('[data-remove]')) return;
    if (e.target.closest('.wl-row')) setTab('chart');
  });
  let searchClosed = 0;
  $('#searchDlg')?.addEventListener('close', () => { searchClosed = Date.now(); });
  const sym = $('#lgSym');
  if (sym) new MutationObserver(() => { if (Date.now() - searchClosed < 1500 && tab !== 'chart' && window.matchMedia(PHONE).matches) setTab('chart'); }).observe(sym, { childList: true, characterData: true, subtree: true });

  setTab(get('tab', 'chart') === 'more' ? 'chart' : get('tab', 'chart'));
  installHint();
}
