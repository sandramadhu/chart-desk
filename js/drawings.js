// Drawings on the price pane: horizontal support/resistance lines, trend lines
// and the measure tool. Lines are kept per symbol and anchored to time and
// price, so a line drawn on the daily chart lands in the same place on the
// weekly or hourly one.
import { store } from './store.js';

const uid = () => Math.random().toString(36).slice(2, 10);
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
function segDist(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

export const COLOR_KEYS = ['auto', 'up', 'down', 'accent', 'amber', 'muted'];

class Primitive {
  constructor(owner) {
    this.owner = owner;
    const renderer = {
      draw: (target) => target.useMediaCoordinateSpace((s) => owner.draw(s.context, s.mediaSize)),
    };
    this.view = { zOrder: () => 'top', renderer: () => renderer };
  }
  attached({ requestUpdate }) { this.requestUpdate = requestUpdate; }
  detached() { this.requestUpdate = null; }
  updateAllViews() {}
  paneViews() { return [this.view]; }
}

export class Drawings {
  /**
   * opts: chart, series, host (chart container), getBars(), theme() -> colors,
   * fmtPrice(v), fmtVol(v), onSelect(sel), onMode(mode), onChange()
   */
  constructor(opts) {
    Object.assign(this, opts);
    this.code = null;
    this.data = { hlines: [], trends: [] };
    this.lines = new Map();
    this.mode = 'cursor';
    this.magnet = store.get('magnet', true);
    this.hidden = false;
    this.sel = null;
    this.draft = null;
    this.measure = null;
    this.drag = null;
    this.undoStack = [];
    this.own = false;
    this.primitive = new Primitive(this);
    this.series.attachPrimitive(this.primitive);
    this.bind();
  }

  // ---- public API -------------------------------------------------------
  setSymbol(code) {
    this.code = code;
    const saved = store.get('drawings.' + code, null);
    this.data = { hlines: saved?.hlines || [], trends: saved?.trends || [] };
    this.undoStack = [];
    this.sel = null;
    this.draft = null;
    this.measure = null;
    this.syncLines();
    this.emitSel();
    this.redraw();
  }
  refresh() { this.recolor(); this.redraw(); }
  count() { return this.data.hlines.length + this.data.trends.length; }
  /** Every line on this symbol locked (and there is at least one). */
  allLocked() { return this.count() > 0 && [...this.data.hlines, ...this.data.trends].every((x) => x.locked); }
  /** Lock or unlock every line on this symbol. */
  setAllLocked(on) {
    if (!this.count()) return;
    this.snapshot();
    const now = Date.now();
    for (const x of [...this.data.hlines, ...this.data.trends]) { x.locked = !!on; x.lockedAt = now; }
    this.save();
    this.emitSel();
    this.redraw();
  }
  setMode(mode) {
    this.mode = mode;
    this.draft = null;
    if (this.measure && !this.measure.done) this.measure = null;
    this.host.dataset.mode = mode;
    this.onMode?.(mode);
    this.redraw();
  }
  setMagnet(on) { this.magnet = on; store.set('magnet', on); }
  setHidden(on) {
    this.hidden = on;
    if (on) this.select(null);
    this.syncLines();
    this.redraw();
  }
  cancel() {
    this.draft = null;
    this.measure = null;
    if (this.mode !== 'cursor') this.setMode('cursor');
    this.select(null);
  }
  updateSelected(patch) {
    const item = this.item(this.sel);
    if (!item) return;
    this.snapshot();
    Object.assign(item, patch);
    if ('locked' in patch) item.lockedAt = Date.now();
    this.syncLines();
    this.save();
    this.emitSel();
    this.redraw();
  }
  /** A level at a typed price, selected, as if placed with the tool. */
  addLevel(price) {
    this.snapshot();
    const hl = { id: uid(), p: price, color: 'auto', style: 'solid' };
    this.data.hlines.push(hl);
    this.syncLines();
    this.save();
    this.setMode('cursor');
    this.select({ type: 'hline', id: hl.id });
  }
  deleteSelected() {
    if (!this.sel) return false;
    this.snapshot();
    const list = this.sel.type === 'hline' ? this.data.hlines : this.data.trends;
    const i = list.findIndex((x) => x.id === this.sel.id);
    if (i >= 0) list.splice(i, 1);
    this.sel = null;
    this.syncLines();
    this.save();
    this.emitSel();
    this.redraw();
    return true;
  }
  clearAll() {
    if (!this.count()) return;
    this.snapshot();
    this.data = { hlines: [], trends: [] };
    this.sel = null;
    this.syncLines();
    this.save();
    this.emitSel();
    this.redraw();
  }
  undo() {
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.data = JSON.parse(prev);
    this.sel = null;
    this.syncLines();
    this.save();
    this.emitSel();
    this.redraw();
    return true;
  }
  canUndo() { return this.undoStack.length > 0; }

  // ---- state helpers ----------------------------------------------------
  snapshot() {
    this.undoStack.push(JSON.stringify(this.data));
    if (this.undoStack.length > 60) this.undoStack.shift();
    this.onChange?.();
  }
  save() {
    if (this.code) store.set('drawings.' + this.code, this.data);
    this.onChange?.();
  }
  item(sel) {
    if (!sel) return null;
    return (sel.type === 'hline' ? this.data.hlines : this.data.trends).find((x) => x.id === sel.id) || null;
  }
  select(sel) {
    this.sel = sel;
    this.recolor();
    this.emitSel();
    this.redraw();
  }
  emitSel() {
    const item = this.item(this.sel);
    this.onSelect?.(item ? { type: this.sel.type, item } : null);
  }
  redraw() { this.primitive.requestUpdate?.(); }

  lastClose() {
    const b = this.getBars();
    return b.length ? b[b.length - 1].close : null;
  }
  colorOf(key, price) {
    const th = this.theme();
    if (key === 'auto') {
      if (price == null) return th.accent;
      const last = this.lastClose();
      return last == null || price <= last ? th.up : th.down;
    }
    return th[key] || th.accent;
  }
  lineOpts(hl) {
    const LS = window.LightweightCharts.LineStyle;
    const color = this.colorOf(hl.color, hl.p);
    const selected = this.sel?.id === hl.id;
    return {
      price: hl.p, color, lineWidth: selected ? 3 : 2,
      lineStyle: hl.style === 'dashed' ? LS.Dashed : LS.Solid,
      axisLabelVisible: true, axisLabelColor: color, axisLabelTextColor: this.theme().onAccent, title: '',
    };
  }
  syncLines() {
    for (const line of this.lines.values()) this.series.removePriceLine(line);
    this.lines.clear();
    if (this.hidden) return;
    for (const hl of this.data.hlines) this.lines.set(hl.id, this.series.createPriceLine(this.lineOpts(hl)));
  }
  recolor() {
    for (const hl of this.data.hlines) this.lines.get(hl.id)?.applyOptions(this.lineOpts(hl));
  }

  // ---- coordinates ------------------------------------------------------
  step(bars, atEnd) {
    const n = bars.length;
    if (n < 2) return 86400;
    const ds = [];
    const from = atEnd ? Math.max(1, n - 25) : 1;
    const to = atEnd ? n : Math.min(n, 26);
    for (let i = from; i < to; i++) ds.push(bars[i].time - bars[i - 1].time);
    ds.sort((a, b) => a - b);
    return ds[ds.length >> 1] || 86400;
  }
  timeToLogical(t) {
    const b = this.getBars();
    const n = b.length;
    if (!n) return null;
    if (t >= b[n - 1].time) return n - 1 + (t - b[n - 1].time) / this.step(b, true);
    if (t <= b[0].time) return (t - b[0].time) / this.step(b, false);
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (b[m].time <= t) lo = m; else hi = m;
    }
    return lo + (t - b[lo].time) / (b[hi].time - b[lo].time);
  }
  logicalToTime(l) {
    const b = this.getBars();
    const n = b.length;
    if (!n) return null;
    if (l >= n - 1) return b[n - 1].time + (l - (n - 1)) * this.step(b, true);
    if (l <= 0) return b[0].time + l * this.step(b, false);
    const i = Math.floor(l);
    return b[i].time + (l - i) * (b[i + 1].time - b[i].time);
  }
  /** The x of a bar index, also between bars (the chart library answers 0 for a fractional index). */
  lx(l) {
    const ts = this.chart.timeScale();
    const i = Math.floor(l);
    const a = ts.logicalToCoordinate(i);
    if (a == null || l === i) return a;
    const b = ts.logicalToCoordinate(i + 1);
    return b == null ? a : a + (b - a) * (l - i);
  }
  xyL(a) {
    const x = this.lx(a.l);
    const y = this.series.priceToCoordinate(a.p);
    return x == null || y == null ? null : { x, y };
  }
  xy(a) {
    const l = this.timeToLogical(a.t);
    return l == null ? null : this.xyL({ l, p: a.p });
  }
  pt(e) {
    const r = this.host.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  inPane(p) {
    const w = this.chart.timeScale().width();
    const h = this.chart.panes()[0].getHeight();
    return p.x >= 0 && p.x <= w && p.y >= 0 && p.y <= h;
  }
  /** Chart point -> { l (bar index), p (price) }, snapped to the bar's OHLC with the magnet on. */
  anchor(p, snapX = true) {
    let l = this.chart.timeScale().coordinateToLogical(p.x);
    let price = this.series.coordinateToPrice(p.y);
    if (l == null || price == null) return null;
    if (this.magnet) {
      const i = Math.round(l);
      const bar = this.getBars()[i];
      if (bar) {
        let best = null;
        let bd = 14;
        for (const v of [bar.open, bar.high, bar.low, bar.close]) {
          const y = this.series.priceToCoordinate(v);
          if (y == null) continue;
          const d = Math.abs(y - p.y);
          if (d < bd) { bd = d; best = v; }
        }
        if (best != null) {
          price = best;
          if (snapX) l = i;
        }
      }
    }
    return { l, p: price };
  }
  extendEnd(A, B, width) {
    if (Math.abs(B.x - A.x) < 0.5) return B;
    const ex = B.x > A.x ? width : 0;
    return { x: ex, y: A.y + ((B.y - A.y) * (ex - A.x)) / (B.x - A.x) };
  }
  hit(p) {
    if (this.hidden) return null;
    const width = this.chart.timeScale().width();
    for (const tl of [...this.data.trends].reverse()) {
      const A = this.xy(tl.a);
      const B = this.xy(tl.b);
      if (!A || !B) continue;
      if (dist(p, A) <= 8) return { type: 'trend', id: tl.id, part: 'a' };
      if (dist(p, B) <= 8) return { type: 'trend', id: tl.id, part: 'b' };
      const E = tl.extend ? this.extendEnd(A, B, width) : B;
      if (segDist(p, A, E) <= 6) return { type: 'trend', id: tl.id, part: 'line' };
    }
    for (const hl of [...this.data.hlines].reverse()) {
      const y = this.series.priceToCoordinate(hl.p);
      if (y != null && Math.abs(y - p.y) <= 5) return { type: 'hline', id: hl.id };
    }
    return null;
  }

  // ---- pointer handling ---------------------------------------------------
  bind() {
    const h = this.host;
    h.addEventListener('pointerdown', (e) => this.down(e), true);
    const block = (e) => {
      if (this.own) {
        e.stopPropagation();
        if (e.cancelable) e.preventDefault();
      }
    };
    h.addEventListener('mousedown', block, true);
    h.addEventListener('touchstart', block, { capture: true, passive: false });
    h.addEventListener('pointermove', (e) => this.move(e), true);
    window.addEventListener('pointerup', (e) => this.up(e), true);
    window.addEventListener('pointercancel', () => { this.own = false; this.drag = null; this.tapLocked = null; }, true);
    h.addEventListener('pointerleave', () => { if (!this.drag) this.setCursor(''); });
  }
  setCursor(c) {
    if (this.host.dataset.cursor !== c) this.host.dataset.cursor = c;
  }
  take(e) {
    this.own = true;
    e.stopPropagation();
    e.preventDefault();
  }
  down(e) {
    if (e.button !== 0) return;
    const p = this.pt(e);
    if (!this.inPane(p)) return;
    this.downAt = p;

    if (this.mode === 'hline') {
      const a = this.anchor(p, false);
      if (!a) return;
      this.take(e);
      this.snapshot();
      const hl = { id: uid(), p: a.p, color: 'auto', style: 'solid' };
      this.data.hlines.push(hl);
      this.syncLines();
      this.save();
      this.setMode('cursor');
      this.select({ type: 'hline', id: hl.id });
      return;
    }
    if (this.mode === 'trend') {
      const a = this.anchor(p);
      if (!a) return;
      this.take(e);
      if (!this.draft) this.draft = { a, b: { ...a } };
      else { this.draft.b = a; this.commitDraft(); }
      this.redraw();
      return;
    }
    if (this.mode === 'measure' || e.shiftKey) {
      const a = this.anchor(p);
      if (!a) return;
      this.take(e);
      if (this.measure && !this.measure.done) this.finishMeasure(a);
      else this.measure = { a, b: { ...a }, done: false };
      this.redraw();
      return;
    }
    if (this.measure) { this.measure = null; this.redraw(); }
    const hit = this.hit(p);
    if (hit && this.item(hit)?.locked) {
      this.tapLocked = { hit, p }; // not taken: a drag pans the chart; a tap (on release) selects the line
      return;
    }
    if (hit) {
      this.take(e);
      this.select({ type: hit.type, id: hit.id });
      const item = this.item(hit);
      this.drag = {
        hit, changed: false, orig: JSON.parse(JSON.stringify(item)),
        l0: this.chart.timeScale().coordinateToLogical(p.x), p0: this.series.coordinateToPrice(p.y),
      };
      this.setCursor(hit.type === 'hline' ? 'ns' : 'move');
    } else if (this.sel) {
      this.select(null);
    }
  }
  move(e) {
    const p = this.pt(e);
    if (this.drag) { this.dragTo(p); return; }
    if (this.draft) {
      const a = this.anchor(p);
      if (a) { this.draft.b = a; this.redraw(); }
      return;
    }
    if (this.measure && !this.measure.done) {
      const a = this.anchor(p);
      if (a) { this.measure.b = a; this.redraw(); }
      return;
    }
    if (this.mode === 'cursor' && !e.buttons && this.inPane(p)) {
      const hit = this.hit(p);
      this.setCursor(hit && !this.item(hit)?.locked ? (hit.type === 'hline' ? 'ns' : hit.part === 'line' ? 'move' : 'grab') : hit ? 'pointer' : '');
    }
  }
  up(e) {
    if (this.tapLocked) {
      const t = this.tapLocked;
      this.tapLocked = null;
      if (dist(this.pt(e), t.p) <= 8) this.select({ type: t.hit.type, id: t.hit.id });
    }
    if (!this.own) return;
    this.own = false;
    const p = this.pt(e);
    const far = this.downAt && dist(p, this.downAt) > 8;
    if (this.drag) {
      const { changed } = this.drag;
      this.drag = null;
      if (changed) this.save();
      this.setCursor('');
      this.emitSel();
      return;
    }
    if (this.draft && far) {
      const a = this.anchor(p);
      if (a) this.draft.b = a;
      this.commitDraft();
      return;
    }
    if (this.measure && !this.measure.done && far) {
      const a = this.anchor(p);
      this.finishMeasure(a || this.measure.b);
    }
  }
  finishMeasure(b) {
    this.measure.b = b;
    this.measure.done = true;
    if (this.mode === 'measure') this.setMode('cursor');
    this.redraw();
  }
  dragTo(p) {
    const d = this.drag;
    const item = this.item(d.hit);
    if (!item || item.locked) return;
    if (!d.changed && this.downAt && dist(p, this.downAt) < 4) return;
    if (!d.changed) {
      this.undoStack.push(JSON.stringify({ ...this.data, ...this.restoreOrig(d) }));
      d.changed = true;
    }
    if (d.hit.type === 'hline') {
      const now = this.series.coordinateToPrice(p.y);
      if (now == null || d.p0 == null) return;
      const y = this.series.priceToCoordinate(d.orig.p + (now - d.p0));
      const a = y == null ? null : this.anchor({ x: p.x, y }, false);
      if (!a) return;
      item.p = a.p;
      this.lines.get(item.id)?.applyOptions(this.lineOpts(item));
      this.emitSel();
      this.redraw();
      return;
    }
    if (d.hit.part === 'a' || d.hit.part === 'b') {
      const a = this.anchor(p);
      if (!a) return;
      item[d.hit.part] = { t: this.logicalToTime(a.l), p: a.p };
    } else {
      const l = this.chart.timeScale().coordinateToLogical(p.x);
      const price = this.series.coordinateToPrice(p.y);
      if (l == null || price == null || d.l0 == null || d.p0 == null) return;
      const dl = l - d.l0;
      const dp = price - d.p0;
      for (const k of ['a', 'b']) {
        item[k] = { t: this.logicalToTime(this.timeToLogical(d.orig[k].t) + dl), p: d.orig[k].p + dp };
      }
    }
    this.redraw();
  }
  restoreOrig(d) {
    // The undo snapshot must hold the line as it was before this drag.
    const key = d.hit.type === 'hline' ? 'hlines' : 'trends';
    return { [key]: this.data[key].map((x) => (x.id === d.orig.id ? d.orig : x)) };
  }
  commitDraft() {
    const { a, b } = this.draft;
    this.draft = null;
    if (Math.abs(a.l - b.l) < 0.01 && a.p === b.p) { this.redraw(); return; }
    this.snapshot();
    const tl = {
      id: uid(), a: { t: this.logicalToTime(a.l), p: a.p }, b: { t: this.logicalToTime(b.l), p: b.p },
      color: 'accent', style: 'solid', extend: false,
    };
    this.data.trends.push(tl);
    this.save();
    this.setMode('cursor');
    this.select({ type: 'trend', id: tl.id });
  }

  // ---- rendering ----------------------------------------------------------
  draw(ctx, size) {
    const th = this.theme();
    ctx.save();
    ctx.font = `500 12px ${th.fontNum}`;
    if (!this.hidden) {
      for (const tl of this.data.trends) this.drawTrend(ctx, size, tl, this.sel?.id === tl.id, th);
      if (this.sel?.type === 'hline') {
        const hl = this.item(this.sel);
        const y = hl && this.series.priceToCoordinate(hl.p);
        if (y != null && !hl.locked) this.handle(ctx, size.width / 2, y, this.colorOf(hl.color, hl.p), th);
      }
    }
    if (this.draft) {
      const A = this.xyL(this.draft.a);
      const B = this.xyL(this.draft.b);
      if (A && B) {
        this.stroke(ctx, A, B, th.accent, 2, 'solid');
        this.handle(ctx, A.x, A.y, th.accent, th);
        this.handle(ctx, B.x, B.y, th.accent, th);
        const dp = this.draft.b.p - this.draft.a.p;
        const bars = Math.round(this.draft.b.l - this.draft.a.l);
        const pct = (dp / this.draft.a.p) * 100;
        this.label(ctx, size, B.x + 10, B.y - 10, [`${sign(dp)}${this.fmtPrice(Math.abs(dp))} (${sign(pct)}${Math.abs(pct).toFixed(2)}%)`, `${bars} bars`], th.accent, th, 'left');
      }
    }
    if (this.measure) this.drawMeasure(ctx, size, th);
    ctx.restore();
  }
  stroke(ctx, A, B, color, width, style) {
    ctx.beginPath();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.setLineDash(style === 'dashed' ? [6, 5] : []);
    ctx.moveTo(A.x, A.y);
    ctx.lineTo(B.x, B.y);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  handle(ctx, x, y, color, th) {
    ctx.beginPath();
    ctx.arc(x, y, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = th.surface;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    ctx.stroke();
  }
  drawTrend(ctx, size, tl, selected, th) {
    const A = this.xy(tl.a);
    const B = this.xy(tl.b);
    if (!A || !B) return;
    const color = this.colorOf(tl.color === 'auto' ? 'accent' : tl.color);
    const E = tl.extend ? this.extendEnd(A, B, size.width) : B;
    this.stroke(ctx, A, E, color, selected ? 3 : 2, tl.style);
    if (selected && !tl.locked) {
      this.handle(ctx, A.x, A.y, color, th);
      this.handle(ctx, B.x, B.y, color, th);
    }
  }
  drawMeasure(ctx, size, th) {
    const { a, b } = this.measure;
    const A = this.xyL(a);
    const B = this.xyL(b);
    if (!A || !B) return;
    const up = b.p >= a.p;
    const color = up ? th.accent : th.down;
    const x0 = Math.min(A.x, B.x);
    const y0 = Math.min(A.y, B.y);
    const w = Math.abs(B.x - A.x);
    const h = Math.abs(B.y - A.y);
    ctx.fillStyle = withAlpha(color, 0.14);
    ctx.fillRect(x0, y0, w, h);
    const mx = x0 + w / 2;
    const my = y0 + h / 2;
    arrow(ctx, { x: mx, y: A.y }, { x: mx, y: B.y }, color);
    arrow(ctx, { x: A.x, y: my }, { x: B.x, y: my }, color);

    const bars = this.getBars();
    const dp = b.p - a.p;
    const pct = (dp / a.p) * 100;
    const nBars = Math.round(b.l - a.l);
    const t1 = this.logicalToTime(a.l);
    const t2 = this.logicalToTime(b.l);
    const lo = Math.max(0, Math.round(Math.min(a.l, b.l)));
    const hi = Math.min(bars.length - 1, Math.round(Math.max(a.l, b.l)));
    let vol = 0;
    for (let i = lo; i <= hi; i++) vol += bars[i].volume || 0;
    const lines = [
      `${sign(dp)}${this.fmtPrice(Math.abs(dp))}  (${sign(pct)}${Math.abs(pct).toFixed(2)}%)`,
      `${nBars} bars, ${span(Math.abs(t2 - t1))}`,
    ];
    if (vol > 0) lines.push(`Vol ${this.fmtVol(vol)}`);
    const ly = up ? y0 - 8 : y0 + h + 8;
    this.label(ctx, size, mx, ly, lines, color, th, 'center', up ? 'bottom' : 'top');
  }
  label(ctx, size, x, y, lines, color, th, align = 'center', vAlign = 'bottom') {
    const padX = 8;
    const lh = 15;
    const w = Math.max(...lines.map((s) => ctx.measureText(s).width)) + padX * 2;
    const h = lines.length * lh + 8;
    let bx = align === 'center' ? x - w / 2 : x;
    let by = vAlign === 'bottom' ? y - h : y;
    bx = Math.max(4, Math.min(size.width - w - 4, bx));
    by = Math.max(4, Math.min(size.height - h - 4, by));
    ctx.fillStyle = color;
    roundRect(ctx, bx, by, w, h, 6);
    ctx.fill();
    ctx.fillStyle = th.onAccent;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    lines.forEach((s, i) => ctx.fillText(s, bx + w / 2, by + 4 + lh * i + lh / 2));
    ctx.textAlign = 'left';
  }
}

const sign = (v) => (v > 0 ? '+' : v < 0 ? '−' : '');
function span(sec) {
  const days = sec / 86400;
  if (days >= 1) return `${Math.round(days)}d`;
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}
function arrow(ctx, A, B, color) {
  const len = Math.hypot(B.x - A.x, B.y - A.y);
  if (len < 2) return;
  ctx.beginPath();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.moveTo(A.x, A.y);
  ctx.lineTo(B.x, B.y);
  ctx.stroke();
  const ang = Math.atan2(B.y - A.y, B.x - A.x);
  const s = Math.min(7, len / 2);
  ctx.beginPath();
  ctx.moveTo(B.x, B.y);
  ctx.lineTo(B.x - s * Math.cos(ang - 0.5), B.y - s * Math.sin(ang - 0.5));
  ctx.moveTo(B.x, B.y);
  ctx.lineTo(B.x - s * Math.cos(ang + 0.5), B.y - s * Math.sin(ang + 0.5));
  ctx.stroke();
}
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
export function withAlpha(color, a) {
  const c = String(color).trim();
  if (c.startsWith('#')) {
    const hex = c.length === 4 ? c.slice(1).split('').map((x) => x + x).join('') : c.slice(1, 7);
    const n = parseInt(hex, 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
  }
  const m = c.match(/rgba?\(([^)]+)\)/);
  if (m) {
    const [r, g, b] = m[1].split(',').map((x) => parseFloat(x));
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }
  return c;
}
