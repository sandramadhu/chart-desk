# Chart Desk

Candlestick charts on 5m, 15m, 1h, 4h, daily, weekly and monthly bars, with a volume pane, support and resistance
lines, trend lines, a measure tool, watchlists and a details panel for the selected symbol. There's no trading in it.

It's static files (`index.html`, `styles.css`, `js/`) plus a small relay (`relay/worker.js`, a Cloudflare Worker) that
holds the EODHD key. The charts use TradingView's open-source
[Lightweight Charts](https://github.com/tradingview/lightweight-charts) library (Apache 2.0, attribution logo kept on
the chart), loaded from jsDelivr. Text uses TradingView's font stack: SF Pro on Apple devices, Trebuchet MS on Windows.

## Using it

- **Symbols.** Start typing anywhere to search. ↑ and ↓ step through the watchlist. The list menu creates, renames and
  deletes lists; `+` adds a symbol; hover a row to remove it. Click a column heading to sort.
- **Lines.** Alt+H, or the third tool, places a level: type its price in the box that opens, or click the chart. A selected level's price can be typed in its toolbar. Auto color draws it green below the price (support) and red
  above (resistance). Alt+T draws a trend line (click twice, or drag). Click a line to select it, then drag it, change
  its color or style, extend a trend line to the right, or press Del. Ctrl+Z undoes. The magnet snaps to the bar's
  open, high, low or close. Lines are saved per symbol in this browser and show on every timeframe.
- **Measure.** Shift+click two points, or Alt+M. Shows the change, percent, bars, days and volume between them.
- **Volume.** After TraderLion's Enhanced Volume: bars at least 1.5x their 50-bar average are drawn solid, and lime
  when the bar closed in the upper half of its range; bars at most 0.5x the average are faint. On daily and weekly
  charts, high-volume bars are labelled with the volume and its % above average, `HV` marks the highest volume in a
  year (252 days, 52 weeks), and low-volume bars get a small down arrow (not the day's or week's bar while it's still trading). Thresholds, the average and the labels are in
  Settings.
- **RS line and RS Rating** (after Fred6724's *RS Rating*), in a pane below the volume: the close over SPY's
  (x 100), with a blue dot where it makes a 52-week high (52 weeks on weekly charts). Its level means nothing, only
  its shape, so it has no scale numbers; the legend gives what it says instead: how much the stock beat or lagged SPY
  over 3 months (5 days on intraday charts) and how far the line is from its 52-week high. The **RS Rating** (1 to 99) ranks
  the stock's RS score, 0.4 x 3-month + 0.2 x 6-month + 0.2 x 9-month + 0.2 x 12-month performance (IBD's
  weighting), among every S&P 500 and S&P 400 member's. The relay works the scores out once a trading day from five
  of EODHD's bulk end-of-day answers. The script on TradingView can only estimate the rank; this one is ranked
  against the members' actual scores. A stock outside the two indexes is ranked against them too. Turn it off in
  Settings.
  The watchlist's **RS** column shows the same rating for every row (sortable; green from 80, red under 40).
  A rating of 80+ whose stock is 15% or more behind SPY over the last 3 months shows **amber with ↓** (e.g. `93↓`):
  the rating looks back a year, so a leader that broke down keeps a high number for months.
  **Both** (the default, Settings → *Show it as*): one line, the RS line, drawn green while Mansfield RS is above 0
  and red below, with the blue dots at its 52-week highs. Color says leading or lagging, a dot says a new RS high,
  the slope says the trend; a green line making blue dots is the strongest picture.
  **Mansfield RS** on its own (Settings → *Show it as*): Stan Weinstein's version of the line, the RS line against its own
  52-week average in % (252 days, 52 weeks or 12 months), drawn green above 0 and red below. Above 0 the stock is
  beating its usual trend against SPY; a cross above 0 is the classic sign of a new leader. The legend says how long
  it has been above or below 0. Intraday charts show the RS line, as a year-long average doesn't fit them.
- **Averages.** The chart opens on weekly bars with the 10-week and 40-week simple averages (lengths in Settings,
  in weeks). Daily charts show the same span in days: SMA 50 and 200 (70 and 280 for crypto, which trades 7 days a
  week). Monthly and intraday charts show the weekly averages themselves, held through each week. A legend chip hides
  an average until the page reloads.
- **Ranges.** 1D to All pick a sensible timeframe and zoom to that period. ADJ adjusts daily prices for dividends
  (splits are always taken out, as on TradingView).
- **Details.** Day and 52-week ranges, volume against its 30-day average, returns (1W to 5Y over calendar periods,
  as TradingView counts them; Price or Total, with SPY's under each), ATR(14) and ATR(40), distance from
  the 50- and 200-day averages, and the 63–21 return (63 trading days ago to 21 days ago).

## Your books and SPY

- **Book lists.** With `BOOK_GITHUB_TOKEN` set, the relay reads signal-generator's ledger and weekly design from its
  `book` branch, and the list menu gains a **Your books** section: one read-only list per book (every arm the ledger
  has, so a new arm or design appears on its own) and **All books**. Each list is named after the strategy the book
  follows: the design sigrunner last ran (`weekly/design.json`, `monthly/design.json` on the book branch), else the
  design its config (`config.github.toml`) applies from today, else the engine arm's name. They sync every 10 minutes; **Sync now** under
  the list name fetches straight away. They show recorded holdings: after a new signal, a list changes once its
  fills are in the ledger.
- **On the chart** of a symbol you hold: each book's average cost (dotted line), buy and sell markers, and for the
  weekly book the stop sigrunner checks: the highest close since the fill less 12.5 × ATR40 (6 × after a close 30%
  above its 50-day average). ATR40 and momentum are computed from EODHD's daily prices the way sigrunner's engine
  computes them. Hide them with the **In your books** chip in the legend.
- **In your books** in the details panel: shares, average cost, value, gain, SPY over the same days, and for the
  weekly book the stop, its width, the highest close since the fill and momentum against SPY's.
- **vs SPY** in the top bar draws SPY from the symbol's price at the left edge of the screen, and the legend gives
  both returns over the bars on screen. The details panel shows SPY's return under each of the symbol's.

To turn the book lists on: create a fine-grained GitHub token with read-only **Contents** access to the repository
that has the `book` branch, add it here as the `BOOK_GITHUB_TOKEN` secret, and run the deploy. `BOOK_REPO` (a
repository variable) names that repository if it isn't `<you>/signal-generator`.

## Coming up

- **Next in line** (in the list menu under *Coming up*): the names the weekly design would buy next, from the engine's
  ranking in the latest weekly signal report: not held, within the design's rank limit (12), best rank first, with
  the rank and its move since the week before (`#4 ↑2`, `new` if it wasn't eligible then). Names the design would
  hold back are dimmed, with the reason on hover: a sector already at 3 holdings, a pending cash takeover, or a 63–21
  return not above 0.
- **Screener**: the latest weekly screener's shortlist (`S`) and watch list (`W`), with its figures on hover.
- **Earnings dates** (Finnhub's calendar, through the relay; EODHD's needs a bigger plan): an `E` marker on the
  chart's time axis, an `E 3d` badge in lists when a report is a week or less away, and the date in the details.
  The calendar from 2 days ago to 4 days ahead reloads every 30 minutes, so a date set or moved this week, and the
  results reported today, show within the half hour. For stocks in the open list and your books reporting within 30
  days, the company's own notice of the date is looked for in its news (Finnhub's free company news, every 12 hours):
  the same date shows `confirmed` (✓ on the badge); a different date within a month replaces the calendar's, marked
  `moved from` the old one, but only when the headline itself names the date and the company. Hover for the headline.
- **News** (Studio; Alpaca's free company news through the relay, the `ALPACA_KEY_ID` / `ALPACA_SECRET_KEY` secrets):
  stories about many stocks, lists, movers, market wraps, previews, transcripts and other companies' news are left
  out; each story gets a type (Results, Guidance, Deal, Leadership, Legal & policy, Capital, Index, Rating, then
  product news, insider trades and price-target changes as background). *Important* is the first seven, plus any story
  on a session the stock moved 4% or more. Details shows the stock's latest stories by day; an `N` above the chart's
  marker strip marks each session with an important story (blue results, amber an event, gray other), and a click
  highlights that day's stories. **News** in the top bar (on the phone, the line in Today) opens one feed for your
  holdings and the open list: the last 7 days by day, Important or All, filtered by type, each with its day's move;
  a tap opens the summary, the article and the chart.
- **Past earnings**: the last 8 reports as `E` markers on the time axis (green beat, red miss, gray no estimate);
  hovering one shows the date (sun: before the open, moon: after the close), the period, EPS reported (GAAP, from
  the SEC filings), adjusted, estimate and surprise, and revenue reported, estimate and surprise. Reported is the adjusted EPS (what estimates forecast, as on TradingView), with GAAP beside it; the surprise is adjusted EPS against the estimate. A report shows from its release (the 8-K), before its 10-Q is filed. Dates, reported EPS
  and revenue come from SEC EDGAR (8-K item 2.02 and the 10-Q/10-K figures; a fourth fiscal quarter is the year less
  its first three). Estimates come from Finnhub's free plan: EPS for the last 4 quarters, revenue for the latest.

### A position's trend

Each card under **In your books** in Details draws the position since its first fill: the return on the money in it
(green above zero, red below; the average cost steps at each fill, as the book counts it), SPY from its open that
first day as a dashed line, and the fills as letters: **B** buy, **+** add, **T** trim, **S** sell. Press and drag
along it (hover on the desktop) to read any day's return and SPY's. The line ends on the card's own figures.

## Indexes

- **S&P 500 and S&P 400** (in the list menu under *Indexes*): every member, read from Wikipedia's member tables
  (the source sigrunner uses for sectors) by the relay at most every 12 hours; the page checks twice a day. A member
  change shows a notice, and a new member is marked `new` for 30 days. Hover a row for the company and its sector.
- **Big lists stay light.** Only the rows on screen are drawn. Live trades go to the open chart, SPY (when compared)
  and the rows on screen, and follow you as you scroll. Those rows also get EODHD quotes every minute. Every other
  member gets a delayed quote every 30 minutes while the market is open (every 12 hours when it's closed), kept in
  the browser, so sorting by change covers the whole index. About 900 tickers a sweep: roughly 12,000 EODHD calls on a
  trading day, plus about 10 a minute for the rows on screen.

## Scanner and market health

- **Filters** above every watchlist: *RS 80+*, *Near high* (within 15% of the 52-week high), *> 50-day* (above the
  50-day average) and, on the index lists, a sector menu; the count shows how many pass. Combine them to find leaders.
- **Scan** columns (the *Prices / Scan* switch): % off the 52-week high (a filled dot when above the 50-day average),
  ADR% (the 20-day average daily range, for sizing), days to the next earnings (amber within a week) and RS. All
  sortable. For S&P 500 and 400 members the 52-week high and 50-day average come from the relay's daily bulk read
  (EODHD's 250-day high and 50-day average; after a split in the year they're worked out from the stock's own
  history instead); ADR% and non-members' figures fill in as rows load.
- **Market health** in the top bar: *Uptrend*, *Under pressure* or *Correction*, SPY, QQQ and IWM against their
  50-day average (green above both averages, amber between, red below the 200-day), the share of S&P 500 and 400
  members above their 50-day, and distribution days (IBD's rule: down 0.2%+ on higher volume in the last 25
  sessions, cancelled by a 5% rally; ETF volume stands in for the index's). Click it for the details and the rule.

## On your iPhone

- **Remove a stock from a list:** swipe its row left and tap **Remove**; the row then asks ("Remove MSFT? from
  Core") with **Cancel** and **Remove**. Nothing goes without that second tap, and **Undo** in the notice puts it back
  where it was. In quick search, tap the ✓ beside a stock to take it out of
  the open list. (Lists that follow your books or an index can't be edited.)

Chart Desk installs like an app, without the App Store: open the site in **Safari**, tap **Share**, then **Add to
Home Screen**. It opens full screen with its own icon, and keeps your settings and access key.

On a phone the page becomes one screen at a time, chosen from a tab bar: **Chart** (timeframes first; the pencil
button opens the drawing tools, including a line at a typed price), **Watchlist** (big rows with the company, the
20-day line, price, change and RS; tap a row for its chart, tap the title to switch lists), **Details**, and **More**
(compare with SPY, theme, settings). Double-tap **Watchlist** to page through your lists: each double tap opens the
next of your watchlists and book lists (not the indexes, Coming up or Pre-market movers), biggest % change first, and its name shows
briefly at the bottom ("N6 · 5 of 7"). On the desktop the same paging is the ‹ 2 / 7 › by the list's title, or the
`[` and `]` keys.
In the Studio look the phone's controls are glass: the tab bar floats as a frosted capsule with the rows scrolling
under it, and the symbol button, timeframes, drawing button, the peek card, the sheets and notices are frosted too. The
chart and the rows themselves are unchanged; the other looks keep the plain bar. Pinch and drag to zoom and scroll the chart. The app's own files are kept on the
phone so it opens quickly; prices and your books always come fresh from the relay.

While the Watchlist or Today screen is fetching, a thin line runs along the top of its rows. During the slow update
of the S&P lists it fills as the prices come in, and the foot of the list says what's loading ("Updating prices ·
120 of 503"). Rows still waiting for a price shimmer. If a fetch fails, the line turns amber and the foot says
*Couldn't update · Tap to retry*. Fetches that finish within 300 ms don't show the line. After a pull to refresh or a
list switch it shows at once and stays at least 1.2 s. The chart view has the same line along its top while a stock you
opened loads; until its bars come, the header shows its ticker with a grey placeholder for the price (not the last
stock's figures), and a stock found by search, in none of your lists, fetches its price at once rather than at the next
minute's poll. The desktop doesn't show the line.

## Quick search (iPhone, Studio)

- **The round button** beside the tab bar opens a sheet with the field at the bottom, over the keyboard. Before you
  type: your recent searches (chips) and the last 12 stocks you viewed. As you type: tickers and names from your
  lists, holdings, recents and the S&P 500 and 400 at once, exact ticker first; when those are few, EODHD's search
  of every listing joins after a pause (1 call).
- **Prices are fresh:** fetched when the sheet opens or the results change, and every 10 seconds while it's open.
  In the session, IEX's real-time trade; pre-market and after hours, IEX's trade (8:00-9:30 and 4:00-5:00 pm ET) or
  the relay's extended-hours quote (re-asked once a minute); overnight, Alpaca's overnight feed; shown as the split
  pill as in lists.
- **The best match sits just above the field** (the sheet reads upward); the exact ticker and US listings come first, other exchanges carry a small tag (F, SA, MX) and preferreds go last.
- **Pick** a row or chip (or press Go for the best match) to open it on the Chart; **+** adds it to the open list.
  Tap above the sheet, drag it down or press Escape to close. Recent searches sync with your other settings.

## Today, breakouts and the list pager

- **Today** (the desktop's *Today* button; the phone's first tab): the market health status; each book's value,
  change today (or the last session) and return since its first fill against SPY over the same days, with the
  monthly total and all books; weekly holdings within 10% of their stop or failing the momentum test; earnings in
  the next two weeks for anything held; and the biggest moves in your books. A book's start is its cash before the
  first fill (today's cash plus what its fills spent), so share corrections in the ledger can shift it slightly.
- **Breakouts on the chart** (daily and weekly, purple `BO`): a close above the base high (the highest high of the
  prior 30 days or 10 weeks, set at least 5 bars before) in the upper half of the bar, on 1.4x the 50-bar average
  volume. Settings turns them off.
- **Breakouts filter and badge**: S&P 500 and 400 members taking out their 52-week high on 1.4x average volume and
  closing in the upper half of the day, in the last session, or today while the market is open (volume paced to the
  time of day).
- **List pager on the phone's chart**: `‹ 3 of 42 ›`, following the list and its filters; swipe the chart's top strip
  sideways, or tap the arrows.

## Pre-market, after hours and overnight

- **Sessions (ET):** pre-market 4:00-9:30, after hours 16:00-20:00, overnight 20:00-4:00 (Nasdaq and NYSE Arca's
  session, Sunday to Thursday nights, none the night before a holiday; its trades count toward the next trading day).
  Friday night, weekends and holidays keep the last session's after-hours price. During the regular session the pill, line and Details block are hidden (the live price is what
  counts); only the Pre-market movers list keeps this morning's moves, frozen, for comparing the gaps.
- **Prices:** EODHD's US extended-hours quote (delayed), through the relay (`/ext`), every 2 minutes before the open
  and after the close for your holdings, the list on screen and the open chart; live trades from Finnhub, where it
  streams them outside the regular session, update them at once. Pre-market from 8:00 and after hours until 5:00 pm,
  IEX's real-time trade every 15 seconds. IEX barely trades after 5:00 pm and not before 8:00 am, and EODHD's quote
  has gone stale (days old in December 2026), so the whole market's last minute, 15 minutes late (Alpaca's free SIP
  1-minute bars from the last hour, through the relay's `/late`, once a minute), stands in wherever it's newer; the
  tooltip's time says how old it is. Before 8:00 am, the night's last trade shows until then.
- **Overnight** (8 pm to 4 am ET): every 15 seconds, each stock's latest overnight trade from Alpaca's overnight feed
  (free with the Alpaca keys; one call for every stock, shared by every device through the relay), measured from the
  last regular close. Before the night's first trade, this evening's after-hours price stays; from 4:00 to 8:00 am,
  until pre-market trades show up, the night's last trade stays, with its time. Labelled **Overnight**, with a moon
  and star.
- **Shown as:** a purple pill in the chart legend, a dashed purple
  line on the chart at that price, and a block under the price in Details with the move from the regular close and
  the time.
- **Pre-market movers / After-hours movers** (the list menu, under your books): everything your books hold, sorted
  by the extended-hours move, biggest gain first, with Ext price, Ext %, Day % and RS. The name follows the session.
- **The 15-minute chart (Studio only):** the `15m` button before D, W and M. Its bars are Alpaca's (free market data,
  the whole market's trades, 60 days, split-adjusted), pre-market, after hours and overnight included, shaded as on
  TradingView: amber before the open, blue after the close, violet overnight. **EXT** (where ADJ is on the daily chart) hides them for the regular
  session alone. No averages on it; the big price and change are the day's. Alpaca's free data stops 15 minutes short
  of now; live trades from Finnhub build the newest candles, in pre-market and after hours too, and Alpaca's bars
  replace them as they come (every few minutes, kept 2 minutes by the relay for every device). US stocks and ETFs only.
  Needs the repository secrets `ALPACA_KEY_ID` and `ALPACA_SECRET_KEY`. The other intraday timeframes stay hidden.

## Treasury yields

- **US05Y, US10Y, US30Y** (codes `US05Y.GBOND`, `US10Y.GBOND`, `US30Y.GBOND`; quick search finds them): the 5, 10 and
  30-year US Treasury yields, in percent to 3 decimals, with the change in points and percent, the daily, weekly and
  monthly charts, and the 20-day line in lists. EODHD's plan has only their previous close, so the relay serves them
  in EODHD's own shapes: the live yield from CNBC's quote service (Tradeweb, real time), else Yahoo's Cboe yield
  indices (^FVX, ^TNX, ^TYX, about 15 minutes late); daily history from Yahoo, else the Federal Reserve's FRED (closes
  only). Free and keyless; kept 30 seconds (history an hour) for every device.
- **Hours:** open 8 am to 5 pm ET on US trading days, the bond market's core session (they move overnight too, more
  slowly). No volume, earnings, news or RS for them.

## Portfolio, fundamentals and industry groups

- **Portfolio** (top bar, Today, the palette, or More on the phone): every book replayed day by day from the ledger
  and valued at each day's close, against SPY bought with the same starting cash at the open of the book's first
  day. All books, the monthly total and each book: value and return, ahead of or behind SPY, the equity curve against
  SPY's, maximum drawdown, closed trades, win rate, average win and loss, profit factor, open positions, how much is
  invested, exposure by sector and the latest closed trades.
- **Earnings and sales growth** in Details: diluted EPS (GAAP) and sales for the last five quarters, each against the
  same quarter a year before, with an arrow where growth sped up and a tag when it sped up three quarters running.
  From the company's 10-Q and 10-K filings (SEC), not EODHD.
- **Market cap** in Details, on the listing line: the shares outstanding from the latest 10-Q or 10-K cover page (for a
  company with share classes, every class from the cover page when the `SEC_CONTACT` secret holds a contact email the
  SEC asks automated readers for, otherwise its latest quarter's average basic shares) times the price now, with its size (mega from
  $200B, large from $10B, mid from $2B, small from $300M, else micro). Hover for the share count and its date. US
  companies only; funds have none.
- **Industry groups:** each S&P 500 and 400 stock's GICS sub-industry (Wikipedia's member tables), the groups ranked
  by their members' average RS score. Details shows the open stock's group and rank (click it for the group's
  stocks); the heatmap's Groups view ranks them all with their strongest members.

## Bases, pivots and tightness (on demand)

Two chips in the legend (daily and weekly charts; also the palette, and the phone's pencil sheet), off by default:
- **Bases:** from a swing high reached after a 25%+ advance, until a close above it (the breakout) or still forming;
  5+ weeks, 5-50% deep. Labelled Flat (15% deep or less), Cup (the low in the middle, the right side back near the
  high), Cup w/ handle (then a pullback of 15% or less in the upper half) or Base, with length and depth, and VCP when
  the pullbacks inside shrink each time (e.g. VCP 24 -> 12 -> 5). Drawn with the pivot (buy point: the high, or the
  handle's high) and the base's low; a base still forming shows its pivot on the price axis, and the chip says how
  far the price is from it.
- **Tight:** inside days or weeks (dots), Tight (5 daily closes within 1.5%), 3WT (three weekly closes within 1.5%),
  VDU (volume under 40% of the 50-day average).

## Command palette, looks and refresh

- **Command palette** (Cmd/Ctrl+K, the top bar's search button, or More > Command on the phone): jump to a symbol
  (your lists first, then EODHD's search), open a list, Today, the heatmap or Settings, switch timeframe or range,
  change the theme, look or accent, toggle the RS pane, volume labels, breakouts, book lines and compare, set the
  scanner's filters, reset the chart or sync the books.
- **Looks:** Classic, Studio, Midnight (deep navy) and Paper (warm and soft), each in light and dark, with five accent
  colours (Settings, or the palette).
- **Studio:** quiet, with the chart first. The price is large, with one line beneath that tells the stock's story: its
  base or breakout, RS, its group, earnings soon and your position. Your fills and breakouts sit on one strip under the
  candles (your fills in amber: filled for a buy, a ring for a sale). The list has the panel to itself; Details slides
  in from the right (the Details button, I, or a click on the story; Esc closes it).
  Today becomes a morning brief: one sentence on the market and your books, three cards (the market, each book against
  SPY over the same days, the leaders nearest a buy point) and what's worth a look. On the phone, a peek under the chart
  (your position, RS, group) pulls up into the details as a sheet.
  Every chart opens at the same candle width: 70 candles on the desktop (about 3½ months of days, 16 months of weeks or 6 years of months) and 34 on the phone (about 7 weeks, 8 months or 3 years), with room on the right for the next earnings date when it is close.
- **Earnings week:** this week's and next week's reports, by day and before the open or after the close, for your
  holdings and lists (or the whole S&P 500 and 400): your position, RS and the last four quarters' beats and misses.
  Views (Studio), the top bar, the palette, Today or the phone's More sheet.
- **Locked lines:** lock a line from its bar (the padlock), or every line on a chart from the tool rail, the palette
  or the phone's pencil sheet. A locked line can't be dragged: a drag across it pans the chart; a tap selects it, to
  unlock it. Locks are saved and sync with the lines.
- **Compact rows:** per list, from the list menu or the palette; the S&P 500 and 400 start compact.
- **Freshness:** the list says when prices last updated ("Live" while trades stream); Today shows its last refresh.
  On the phone, pull the list or Today down to refresh.

## Performance

- Daily history loads the last 6 years (enough for 5-year returns, the 40-week average and a year of RS); the full
  history since 1995 loads only for the monthly chart, All, or when you scroll back to the start of what's loaded
  (the same bars stay on screen as the older ones arrive). Sparklines download a sixth as much.
- A live trade updates only the newest bar, its averages, volume colour and RS point (rebuilt from the last rows of
  the history, which gives the same result); the list redraws only when a row on screen changed; number and date
  formatters are made once.

## Your setup on every device

Settings, watchlists, drawn lines (per symbol), the scanner's filters, recent symbols and the magnet setting are
kept on your relay as well as in the browser, and shared by every device that uses it (desktop, the iPhone app,
Safari). Each device pulls when it opens, when it comes back to the foreground and every minute, and sends its own
changes a few seconds after they're made. The latest change wins, item by item (one symbol's lines, one list set).
The relay address and access key, and the panel width, stay on each device: enter the key once on a new device and
everything else follows. Settings shows when it last synced. Stored in a Durable Object (`PREFS`), on Cloudflare's
free plan.

## Keeping EODHD calls down

Each delayed quote costs an EODHD call (1 a ticker), so the page fetches only what can have changed:

- **Hidden tabs and apps fetch nothing.** Back on screen, everything that was due is fetched at once.
- **Open markets only.** After the US close a stock is fetched until its closing price is in, then not again until the
  next session, even when crypto or currencies on screen keep trading.
- **Live trades first.** A stock whose price streams from Finnhub has its day's open and volume fetched every 5 minutes,
  not every minute; its price still moves with every trade.
- **Pre-market and after hours** are fetched every 2 minutes while that window is open; overnight prices come from
  Alpaca, not EODHD, so the night costs no EODHD calls beyond one an hour.
- **One cache for every device.** The relay keeps each ticker's quote for 45 seconds (pre-market and after hours a minute),
  so what the phone fetched also answers the desktop.
- **Real-time prices in the session from IEX.** In the US regular session the list, chart and details take the latest
  trade every 15 seconds from Alpaca's free real-time IEX feed (one call for every stock, shared by every device through
  the relay); EODHD's delayed quote is fetched every 5 minutes for the day's figures. Stocks streaming from Finnhub move
  with every trade.
- **RS ratings once a session.** The relay works them out once for every device and keeps the result, and keeps each
  session's closes: a day's closes come back as the 3, 6, 9 and 12-month marks, so later sessions fetch only the days
  not kept yet (about 5,000 calls a day at first, falling toward about 1,000 as the year's closes are kept).
- **Daily history until it changes.** The relay keeps end-of-day history until 6:30 pm New York time, when the day's
  row is added (at most 12 hours), not 5 minutes.

- **Pre-market and after hours in the lists** (Studio): the change pill shows the session's change, then, in purple
  with a sun (pre-market), moon (after hours) or moon and star (overnight), the move since the close; its price and time are in the tooltip, and
  a dash means no trade yet. On the phone the 20-day line moves up beside the price to make room.

### What the browser keeps

- **The earnings calendar** only for the S&P 500 and 400, your lists, holdings and recent stocks (about 0.2 MB of the
  1.4 MB Finnhub sends); any other stock fetches its own dates when it's opened.
- **Tidied once a session:** each stock's earnings results past a day, quarterly EPS past a week, quotes kept for lists
  that are gone, and earlier days' pre-market copies. Settings, lists, drawings and books are never touched.
- **When storage is full,** the copies of relay data go first (they can be fetched again) and the save is tried again.
- **Memory:** full daily histories for the open stock, the last ten opened and the benchmark; every other list stock
  keeps its last 300 days (enough for its 20-day chart, RS, 52-week range and averages). Opening one fetches its full
  history again from the relay's cache, with no EODHD call.

**Settings > API usage** shows EODHD's own count for the day (it resets at midnight GMT, 4 pm PT in winter) and the
relay's meter: the calls it made each hour, by reason and device, and how many its cache answered instead.

## Data

- **History and delayed quotes: EODHD**, through the relay: US stocks and ETFs (`SPY`), currencies (`EURUSD.FOREX`),
  coins (`BTC-USD.CC`) and anything else EODHD covers. The watchlist and the open chart refresh every minute from
  EODHD's real-time endpoint, which EODHD describes as delayed (about 15 minutes) for US stocks. Intraday history is
  45 days of 5-minute bars and two years of hourly bars.
- **Live trades: Finnhub** (optional, free tier), through the relay. Each trade updates the open chart's last candle,
  the watchlist and the details panel as it arrives, for up to 50 symbols: US stocks, currencies (OANDA) and coins
  (Coinbase). US trades count only during the regular session (9:30 to 16:00 ET). Volume for the newest bars fills in
  when EODHD's history catches up. Symbols Finnhub doesn't carry stay on EODHD's delayed quotes.
  Finnhub allows one live connection per key, so the relay holds that one connection (a Durable Object, on
  Cloudflare's free plan) and shares it between every tab and device; it closes a minute after the last page does.

Without a relay the page uses sample data in `sample/` (git-ignored), made by `node tools/fetch-sample.mjs` with
EODHD's public demo key.

## Deploy (GitHub Pages and Cloudflare, both free)

1. **Cloudflare.** Sign up at cloudflare.com, open **Workers & Pages** once and choose a `workers.dev` subdomain.
   Under **My Profile → API Tokens**, create a token from the **Edit Cloudflare Workers** template. Note the token and
   your **Account ID** (on the Workers & Pages overview).
2. **This repository's secrets** (Settings → Secrets and variables → Actions → New repository secret):
   `EODHD_API_KEY`, `CHARTS_ACCESS_KEY` (a password you make up), `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
   and optionally `FINNHUB_API_KEY` for live trades.
3. **Pages.** Settings → Pages → Build and deployment → Source: **GitHub Actions**.
4. **Run it.** Actions → deploy → Run workflow (or push to `main`). The relay deploys first, then the page, at
   `https://<your-name>.github.io/<repository>/`.
5. **Open the page**, enter your `CHARTS_ACCESS_KEY` in Settings once. The browser remembers it.

The page is public, like every GitHub Pages site on the free plan. The EODHD key never reaches it: it lives in the
repository's secrets and the Worker, and the Worker answers only requests that carry your access key and come from
your `github.io` address.

To check the live feeds, run Actions → check → Run workflow: it connects to Finnhub directly and through the relay
and prints what comes back (never the keys).

## Run it on your computer

```bash
EODHD_API_TOKEN=your-key node relay/dev-server.mjs
```

Open http://localhost:8787, choose **EODHD through your relay** in Settings, leave the address empty and enter the
access key `local`. Node 20 or newer; nothing to install.
