/* ALD Markets — canvas charting: candlestick/line price chart, portfolio area chart,
   order-book depth chart and sparklines. All charts read live data from the engine. */
(function () {
  'use strict';
  const { U, TF } = window.ALD;

  const FAM = 'Inter, "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, Roboto, sans-serif';
  const C = {
    bg: '#10151D', grid: 'rgba(139,149,167,0.065)', border: '#222B38', text: '#8B95A7', muted: '#626D80', bright: '#F1F4F8',
    up: '#16C784', down: '#EA3943', upVol: 'rgba(22,199,132,0.26)', downVol: 'rgba(234,57,67,0.26)',
    cross: 'rgba(200,208,220,0.38)', label: '#2A3341', gold: '#C8A96A', ema20: '#5B8DEF', ema50: '#B48AE6'
  };
  const reduced = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);

  function prep(cv) {
    const w = cv.clientWidth, h = cv.clientHeight;
    if (w < 10 || h < 10) return null;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.round(w * dpr), H = Math.round(h * dpr);
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y); ctx.closePath();
  }
  const tzOff = () => new Date().getTimezoneOffset() * 6e4;
  const IVS = [6e4, 12e4, 3e5, 6e5, 9e5, 18e5, 36e5, 72e5, 108e5, 144e5, 216e5, 432e5, 864e5, 1728e5, 6048e5, 12096e5, 2592e6];

  /* ======================================================================
     Main price chart
     ====================================================================== */
  class PriceChart {
    constructor(cv, eng, opts = {}) {
      this.cv = cv; this.eng = eng;
      this.tf = '1m'; this.type = 'candle';
      this.showVol = true; this.ema20 = true; this.ema50 = false;
      this.sp = 9; this.scroll = 0; this.scrollTarget = null; this.rightPad = 6; this.vshift = 0; this.fit = true; this.fitted = false;
      this.yMin = null; this.yMax = null; this.yAnim = false;
      this.mouse = null; this.drag = null; this.dirty = true;
      this.disp = null; this.dispKey = null;
      this.axisW = 74; this.timeH = 24;
      this.onFollow = opts.onFollow || (() => {});
      this._lastF = true;
      this.lastFrame = performance.now();

      new ResizeObserver(() => { this.dirty = true; }).observe(cv.parentElement);
      this._bind();
      eng.on('tick', () => { this.dirty = true; });
      eng.on('candle', (tf) => {
        if (tf !== this.tf) return;
        if (this.scroll < 0.01 && !this.drag) { if (!reduced) this.vshift = Math.max(-2, this.vshift - 1); }
        else { this.scroll += 1; if (this.scrollTarget != null && this.scrollTarget > 0) this.scrollTarget += 1; }
        this.dirty = true;
      });
      eng.on('reset', () => this.resetView(true));
      eng.on('resync', () => { this.vshift = 0; this.disp = null; this.dirty = true; });
      // countdown on the price tag follows the real clock even between quotes
      setInterval(() => { this.dirty = true; }, 1000);
      this._frame = this._frame.bind(this);
      requestAnimationFrame(this._frame);
    }

    data() { return this.eng.series[this.tf]; }
    setTf(tf) { if (!TF[tf]) return; this.tf = tf; this.resetView(true); }
    setType(t) { this.type = t === 'line' ? 'line' : 'candle'; this.dirty = true; }
    resetView(hard) {
      this.sp = 9; this.scroll = 0; this.scrollTarget = null; this.vshift = 0; this.fit = true;
      if (hard) { this.yMin = this.yMax = null; this.disp = null; this.dispKey = null; }
      this.dirty = true; this._notify();
    }
    goLive() { this.scrollTarget = 0; this.dirty = true; }
    _notify() { const f = this.scroll < 0.5; if (f !== this._lastF) { this._lastF = f; this.onFollow(f); } }
    _clampScroll(s) { return U.clamp(s, 0, Math.max(0, this.data().length - 8)); }

    _bind() {
      const cv = this.cv;
      const pos = (e) => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
      cv.addEventListener('mousemove', (e) => {
        this.mouse = pos(e);
        if (this.drag) {
          this.scroll = this._clampScroll(this.drag.s + (this.mouse.x - this.drag.x) / this.sp);
          this.scrollTarget = null;
          this._notify();
        }
        this.dirty = true;
      });
      cv.addEventListener('mouseleave', () => { this.mouse = null; this.dirty = true; });
      cv.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        const p = pos(e);
        if (p.x > cv.clientWidth - this.axisW) return;
        this.drag = { x: p.x, s: this.scroll };
        cv.classList.add('grabbing');
        e.preventDefault();
      });
      window.addEventListener('mouseup', () => {
        if (!this.drag) return;
        this.drag = null;
        cv.classList.remove('grabbing');
        if (this.scroll < 0.35) this.scrollTarget = 0;
        this.dirty = true;
      });
      cv.addEventListener('wheel', (e) => {
        e.preventDefault();
        const p = pos(e);
        const plotW = cv.clientWidth - this.axisW;
        if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
          const d = e.shiftKey ? e.deltaY : e.deltaX;
          this.scroll = this._clampScroll(this.scroll - d / this.sp * 0.6);
          this.scrollTarget = null;
        } else {
          this.fit = false;
          const ns = U.clamp(this.sp * Math.exp(-e.deltaY * 0.0012), 2, 42);
          if (this.scroll > 0.01) {
            const k = (plotW - p.x) / this.sp - this.rightPad + this.scroll - 0.5;
            this.scroll = this._clampScroll(k - (plotW - p.x) / ns + this.rightPad + 0.5);
          }
          this.sp = ns;
        }
        this._notify();
        this.dirty = true;
      }, { passive: false });
      cv.addEventListener('dblclick', () => this.resetView(false));
    }

    _frame(now) {
      const dt = Math.min(100, now - this.lastFrame);
      this.lastFrame = now;
      let anim = false;
      if (this.vshift !== 0) {
        this.vshift *= Math.exp(-dt / 70);
        if (Math.abs(this.vshift) < 0.003) this.vshift = 0;
        anim = true;
      }
      if (this.scrollTarget != null) {
        this.scroll += (this.scrollTarget - this.scroll) * (1 - Math.exp(-dt / 80));
        if (Math.abs(this.scroll - this.scrollTarget) < 0.01) { this.scroll = this.scrollTarget; this.scrollTarget = null; }
        anim = true;
        this._notify();
      }
      const arr = this.data();
      const last = arr[arr.length - 1];
      if (last) {
        if (this.dispKey !== last.t || this.disp == null) { this.dispKey = last.t; this.disp = last.c; }
        else if (this.disp !== last.c) {
          const k = reduced ? 1 : 1 - Math.exp(-dt / 110);
          this.disp += (last.c - this.disp) * k;
          if (Math.abs(last.c - this.disp) <= last.c * 2e-7) this.disp = last.c;
          anim = true;
        }
      }
      if ((this.dirty || anim || this.yAnim) && this.cv.offsetParent !== null) {
        this.dirty = false;
        this.draw(dt);
      }
      requestAnimationFrame(this._frame);
    }

    draw(dt) {
      const S = prep(this.cv);
      if (!S) return;
      const { ctx, w, h } = S;
      const arr = this.data(), n = arr.length;
      if (!n) return;
      const plotW = w - this.axisW, plotH = h - this.timeH;
      // Default view: when the whole series fits at a readable candle width (1D, 4H), show all of
      // it across the chart; otherwise the standard 9 px spacing. Mouse-wheel zoom takes over.
      if (this.fit) {
        const s = plotW / (n + this.rightPad + 1);
        this.fitted = s >= 3;
        this.sp = this.fitted ? Math.min(s, 42) : 9;
      } else this.fitted = false;
      const sp = this.sp;
      const volH = this.showVol ? Math.round(plotH * 0.16) : 0;
      const top = 44, bot = plotH - (this.showVol ? volH + 12 : 14);
      const disp = this.disp != null ? this.disp : arr[n - 1].c;
      const closeOf = (i) => (i === n - 1 ? disp : arr[i].c);
      const xOf = (i) => plotW - (this.rightPad + (n - 1 - i) - this.scroll + this.vshift + 0.5) * sp;
      const kmax = plotW / sp + 0.5 - this.rightPad + this.scroll - this.vshift;
      const kmin = -1.5 - this.rightPad + this.scroll - this.vshift;
      const i0 = Math.max(0, Math.floor(n - 1 - kmax)), i1 = Math.min(n - 1, Math.ceil(n - 1 - kmin));

      // EMAs over the full series (bounded buffer; cheap)
      const ema = (period) => {
        const out = new Float64Array(n), a = 2 / (period + 1);
        let e = arr[0].c;
        for (let i = 0; i < n; i++) { const c = closeOf(i); e = i === 0 ? c : e + a * (c - e); out[i] = e; }
        return out;
      };
      const e20 = this.ema20 ? ema(20) : null, e50 = this.ema50 ? ema(50) : null;

      // ---- vertical auto-scale (expand instantly, contract smoothly)
      let lo = Infinity, hi = -Infinity, vmax = 0, hiI = -1, loI = -1;
      for (let i = i0; i <= i1; i++) {
        const c = arr[i];
        let H, L;
        if (this.type === 'line') { H = L = closeOf(i); } else { H = Math.max(c.h, closeOf(i)); L = Math.min(c.l, closeOf(i)); }
        if (H > hi) { hi = H; hiI = i; } if (L < lo) { lo = L; loI = i; }
        if (c.v > vmax) vmax = c.v;
        if (e20 && i > 20) { hi = Math.max(hi, e20[i]); lo = Math.min(lo, e20[i]); }
        if (e50 && i > 50) { hi = Math.max(hi, e50[i]); lo = Math.min(lo, e50[i]); }
      }
      if (!Number.isFinite(lo)) { lo = hi = disp; }
      let span = hi - lo;
      const minSpan = Math.max(((hi + lo) / 2) * 0.004, 1e-9);
      if (span < minSpan) { const m = (hi + lo) / 2; lo = m - minSpan / 2; hi = m + minSpan / 2; span = minSpan; }
      // Price-axis headroom: 5 %; the full-history view gets 14 % so a long trend is not compressed.
      const padY = this.fitted ? 0.14 : 0.05;
      const tLo = lo - span * padY, tHi = hi + span * padY;
      if (this.yMin == null || !Number.isFinite(this.yMin)) { this.yMin = tLo; this.yMax = tHi; }
      else {
        const k = reduced ? 1 : 1 - Math.exp(-dt / 140);
        this.yMin = tLo < this.yMin ? tLo : this.yMin + (tLo - this.yMin) * k;
        this.yMax = tHi > this.yMax ? tHi : this.yMax + (tHi - this.yMax) * k;
      }
      this.yAnim = Math.abs(this.yMin - tLo) + Math.abs(this.yMax - tHi) > span * 0.002;
      const yMin = this.yMin, yMax = this.yMax;
      const yOf = (p) => bot - ((p - yMin) / (yMax - yMin)) * (bot - top);
      const pOfY = (y) => yMin + ((bot - y) / (bot - top)) * (yMax - yMin);

      ctx.fillStyle = C.bg;
      ctx.fillRect(0, 0, w, h);

      // ---- watermark (persistent simulation designation)
      ctx.save();
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(241,244,248,0.03)';
      ctx.font = '700 52px ' + FAM;
      ctx.fillText('ALD/USD', plotW / 2, (top + bot) / 2 - 12);
      ctx.fillStyle = 'rgba(200,169,106,0.17)';
      ctx.font = '600 11px ' + FAM;
      if ('letterSpacing' in ctx) ctx.letterSpacing = '3px';
      ctx.fillText('SIMULATED MARKET  ·  ' + this.tf.toUpperCase(), plotW / 2, (top + bot) / 2 + 24);
      ctx.restore();

      // ---- price grid
      const step = U.niceStep((yMax - yMin) / Math.max(2, (bot - top) / 46));
      const dec = Math.max(U.priceDecimals((yMax + yMin) / 2), Math.min(8, U.stepDecimals(step)));
      const priceLabels = [];
      ctx.strokeStyle = C.grid; ctx.lineWidth = 1;
      ctx.beginPath();
      const g0 = Math.ceil(yMin / step), g1 = Math.floor(yMax / step);
      for (let g = g0; g <= g1 && g - g0 < 60; g++) {
        const p = g * step, y = Math.round(yOf(p)) + 0.5;
        if (y < 6 || y > plotH - 4) continue;
        ctx.moveTo(0, y); ctx.lineTo(plotW, y);
        priceLabels.push([y, p]);
      }
      ctx.stroke();

      // ---- time grid
      const tfMs = TF[this.tf];
      let iv = IVS[IVS.length - 1];
      for (const c of IVS) { if (c >= tfMs && (c / tfMs) * sp >= 86) { iv = c; break; } }
      const tz = tzOff();
      const timeLabels = [];
      let lastX = -1e9;
      for (let i = Math.max(1, i0); i <= i1; i++) {
        const t = arr[i].t, tp = arr[i - 1].t;
        let isNew;
        if (iv >= 2592e6) isNew = new Date(t).getMonth() !== new Date(tp).getMonth();
        else isNew = Math.floor((t - tz) / iv) !== Math.floor((tp - tz) / iv);
        if (!isNew) continue;
        const x = xOf(i);
        if (x < 20 || x > plotW - 20 || x - lastX < 64) continue;
        lastX = x;
        const dayChange = Math.floor((t - tz) / 864e5) !== Math.floor((tp - tz) / 864e5);
        let label;
        if (iv >= 2592e6) label = U.mon(t);
        else if (tfMs >= 864e5 || iv >= 864e5) label = U.dayMon(t);
        else label = dayChange ? U.dayMon(t) : U.hm(t);
        timeLabels.push([Math.round(x) + 0.5, label, dayChange]);
      }
      ctx.beginPath();
      for (const [x] of timeLabels) { ctx.moveTo(x, 0); ctx.lineTo(x, plotH); }
      ctx.stroke();

      ctx.save();
      ctx.beginPath(); ctx.rect(0, 0, plotW, plotH); ctx.clip();
      const bw = Math.max(1, Math.floor(sp * 0.72) - (Math.floor(sp * 0.72) % 2 === 0 && sp > 3 ? 1 : 0));

      // ---- volume
      if (this.showVol && vmax > 0) {
        const vb = plotH - 1;
        for (let pass = 0; pass < 2; pass++) {
          ctx.fillStyle = pass ? C.downVol : C.upVol;
          for (let i = i0; i <= i1; i++) {
            const c = arr[i];
            const up = closeOf(i) >= c.o;
            if (up === !!pass) continue;
            const vh = Math.max(1, Math.round((c.v / vmax) * volH));
            const x = Math.round(xOf(i));
            ctx.fillRect(x - (bw - 1) / 2, vb - vh, bw, vh);
          }
        }
      }

      // ---- price series
      if (this.type === 'candle') {
        for (let pass = 0; pass < 2; pass++) {
          ctx.fillStyle = pass ? C.down : C.up;
          for (let i = i0; i <= i1; i++) {
            const c = arr[i], cl = closeOf(i);
            const up = cl >= c.o;
            if (up === !!pass) continue;
            const H = Math.max(c.h, cl, c.o), L = Math.min(c.l, cl, c.o);
            const x = Math.round(xOf(i));
            const yH = Math.round(yOf(H)), yL = Math.round(yOf(L));
            ctx.fillRect(x, yH, 1, Math.max(1, yL - yH));
            const yo = yOf(c.o), yc = yOf(cl);
            const by = Math.round(Math.min(yo, yc)), bh = Math.max(1, Math.round(Math.abs(yo - yc)));
            if (bw >= 3) ctx.fillRect(x - (bw - 1) / 2, by, bw, bh);
            else ctx.fillRect(x, by, 1, bh);
          }
        }
      } else {
        const grad = ctx.createLinearGradient(0, top, 0, bot);
        grad.addColorStop(0, 'rgba(200,169,106,0.20)');
        grad.addColorStop(1, 'rgba(200,169,106,0)');
        ctx.beginPath();
        let first = true;
        for (let i = i0; i <= i1; i++) { const x = xOf(i), y = yOf(closeOf(i)); if (first) { ctx.moveTo(x, y); first = false; } else ctx.lineTo(x, y); }
        ctx.strokeStyle = C.gold; ctx.lineWidth = 1.6; ctx.lineJoin = 'round';
        ctx.stroke();
        ctx.lineTo(xOf(i1), bot); ctx.lineTo(xOf(i0), bot); ctx.closePath();
        ctx.fillStyle = grad; ctx.fill();
      }

      // ---- EMAs
      const drawLine = (arrE, color, from) => {
        ctx.beginPath();
        let started = false;
        for (let i = Math.max(i0, from); i <= i1; i++) {
          const x = xOf(i), y = yOf(arrE[i]);
          if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = color; ctx.lineWidth = 1.2; ctx.stroke();
      };
      if (e20) drawLine(e20, C.ema20, 10);
      if (e50) drawLine(e50, C.ema50, 25);

      // ---- visible high / low markers
      ctx.font = '10px ' + FAM; ctx.fillStyle = C.text; ctx.textBaseline = 'middle';
      const mark = (i, price, above) => {
        if (i < 0) return;
        const x = xOf(i), y = yOf(price) + (above ? -7 : 7);
        const txt = U.num(price, dec);
        const right = x + 60 < plotW;
        ctx.textAlign = right ? 'left' : 'right';
        ctx.fillText((right ? '— ' : '') + txt + (right ? '' : ' —'), right ? x + 4 : x - 4, y);
      };
      if (this.type === 'candle' && i1 - i0 > 8) { mark(hiI, hi, true); mark(loI, lo, false); }

      // ---- last price line
      const lastC = arr[n - 1];
      const upLast = disp >= lastC.o;
      const lc = upLast ? C.up : C.down;
      const ly = Math.round(yOf(disp)) + 0.5;
      ctx.setLineDash([2, 3]);
      ctx.strokeStyle = upLast ? 'rgba(22,199,132,0.75)' : 'rgba(234,57,67,0.75)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(0, ly); ctx.lineTo(plotW, ly); ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();

      // ---- crosshair lines
      let hover = null;
      const m = this.mouse;
      if (m && m.x >= 0 && m.x < plotW && m.y >= 0 && m.y < plotH) {
        const k = (plotW - m.x) / sp - this.rightPad + this.scroll - this.vshift - 0.5;
        const i = U.clamp(n - 1 - Math.round(k), 0, n - 1);
        hover = { i, x: Math.round(xOf(i)) + 0.5, y: Math.round(m.y) + 0.5 };
        ctx.setLineDash([3, 3]); ctx.strokeStyle = C.cross; ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(hover.x, 0); ctx.lineTo(hover.x, plotH);
        ctx.moveTo(0, hover.y); ctx.lineTo(plotW, hover.y);
        ctx.stroke(); ctx.setLineDash([]);
      }

      // ---- price axis
      ctx.fillStyle = C.bg; ctx.fillRect(plotW, 0, this.axisW, h);
      ctx.fillStyle = C.border; ctx.fillRect(plotW, 0, 1, h);
      ctx.font = '11px ' + FAM; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillStyle = C.text;
      for (const [y, p] of priceLabels) ctx.fillText(U.num(p, dec), plotW + 9, y);

      // current price tag with candle countdown
      const tagY = U.clamp(ly, 14, plotH - 22);
      ctx.fillStyle = lc;
      roundRect(ctx, plotW + 2, tagY - 10, this.axisW - 4, 32, 2); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.font = '600 11px ' + FAM;
      ctx.fillText(U.num(disp, dec), plotW + 8, tagY);
      ctx.font = '10px ' + FAM; ctx.fillStyle = 'rgba(255,255,255,0.78)';
      ctx.fillText(U.dur(lastC.t + tfMs - this.eng.now()), plotW + 8, tagY + 13);

      // ---- time axis
      ctx.fillStyle = C.bg; ctx.fillRect(0, plotH, plotW, this.timeH);
      ctx.fillStyle = C.border; ctx.fillRect(0, plotH, w, 1);
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (const [x, label, strong] of timeLabels) {
        ctx.fillStyle = strong ? C.bright : C.text;
        ctx.font = (strong ? '600 ' : '') + '11px ' + FAM;
        ctx.fillText(label, x, plotH + this.timeH / 2 + 1);
      }

      // ---- crosshair labels
      if (hover) {
        const hp = pOfY(hover.y);
        ctx.fillStyle = C.label;
        roundRect(ctx, plotW + 2, hover.y - 10, this.axisW - 4, 20, 2); ctx.fill();
        ctx.fillStyle = C.bright; ctx.font = '11px ' + FAM; ctx.textAlign = 'left';
        ctx.fillText(U.num(hp, dec), plotW + 8, hover.y);
        const tl = tfMs >= 864e5 ? U.dateLong(arr[hover.i].t) : U.dateLong(arr[hover.i].t) + '  ' + U.hm(arr[hover.i].t);
        ctx.font = '11px ' + FAM;
        const tw = ctx.measureText(tl).width + 16;
        const tx = U.clamp(hover.x - tw / 2, 0, plotW - tw);
        ctx.fillStyle = C.label;
        roundRect(ctx, tx, plotH + 3, tw, this.timeH - 6, 2); ctx.fill();
        ctx.fillStyle = C.bright; ctx.textAlign = 'center';
        ctx.fillText(tl, tx + tw / 2, plotH + this.timeH / 2 + 1);
      }

      // ---- legend (hovered candle or live candle)
      const li = hover ? hover.i : n - 1;
      const c = arr[li], cl = closeOf(li);
      const H = Math.max(c.h, cl), L = Math.min(c.l, cl);
      const chg = ((cl - c.o) / c.o) * 100;
      const vc = cl >= c.o ? C.up : C.down;
      let x = 12;
      const y = 16;
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      const seg = (txt, color, font) => { ctx.font = font || '11px ' + FAM; ctx.fillStyle = color; ctx.fillText(txt, x, y); x += ctx.measureText(txt).width; };
      seg('ALD/USD', C.bright, '600 11.5px ' + FAM); seg('  ·  ' + this.tf + '  ·  ALD Markets Sim', C.muted);
      x += 14;
      seg('O ', C.muted); seg(U.num(c.o, dec) + '  ', vc);
      seg('H ', C.muted); seg(U.num(H, dec) + '  ', vc);
      seg('L ', C.muted); seg(U.num(L, dec) + '  ', vc);
      seg('C ', C.muted); seg(U.num(cl, dec) + '  ', vc);
      seg(U.pct(chg) + '   ', vc);
      seg('Vol ', C.muted); seg(U.compact(c.v) + ' ALD', C.text);
      x = 12;
      const y2 = 33;
      const seg2 = (txt, color) => { ctx.font = '11px ' + FAM; ctx.fillStyle = color; ctx.fillText(txt, x, y2); x += ctx.measureText(txt).width; };
      if (e20) { seg2('EMA 20 ', C.muted); seg2(U.num(e20[li], dec) + '    ', C.ema20); }
      if (e50) { seg2('EMA 50 ', C.muted); seg2(U.num(e50[li], dec), C.ema50); }
    }
  }

  /* ======================================================================
     Area chart (portfolio valuation history)
     ====================================================================== */
  class AreaChart {
    constructor(cv, opts) {
      this.cv = cv; this.o = opts; this.mouse = null;
      new ResizeObserver(() => this.draw()).observe(cv.parentElement);
      cv.addEventListener('mousemove', (e) => { const r = cv.getBoundingClientRect(); this.mouse = { x: e.clientX - r.left, y: e.clientY - r.top }; this.draw(); });
      cv.addEventListener('mouseleave', () => { this.mouse = null; this.draw(); });
    }
    draw() {
      if (this.cv.offsetParent === null) return;
      const S = prep(this.cv);
      if (!S) return;
      const { ctx, w, h } = S;
      ctx.fillStyle = C.bg; ctx.fillRect(0, 0, w, h);
      if (this.o.masked()) {
        ctx.fillStyle = C.muted; ctx.font = '12px ' + FAM; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText('Portfolio values are hidden', w / 2, h / 2 - 8);
        ctx.font = '11px ' + FAM; ctx.fillStyle = '#4C5668';
        ctx.fillText('Use the eye icon to reveal balances', w / 2, h / 2 + 10);
        return;
      }
      const pts = this.o.points();
      if (!pts || pts.length < 2) return;
      const axisW = 84, bottomH = 22, top = 14;
      const plotW = w - axisW, plotH = h - bottomH;
      let lo = Infinity, hi = -Infinity;
      for (const p of pts) { if (p.v < lo) lo = p.v; if (p.v > hi) hi = p.v; }
      let span = hi - lo;
      if (span < Math.abs(hi) * 0.002 + 1e-6) { const m = (hi + lo) / 2; span = Math.abs(m) * 0.002 + 1; lo = m - span / 2; hi = m + span / 2; }
      lo -= span * 0.1; hi += span * 0.1;
      const xOf = (i) => (i / (pts.length - 1)) * (plotW - 8) + 4;
      const yOf = (v) => plotH - 6 - ((v - lo) / (hi - lo)) * (plotH - 6 - top);
      const step = U.niceStep((hi - lo) / Math.max(2, plotH / 42));
      ctx.strokeStyle = C.grid; ctx.lineWidth = 1; ctx.font = '11px ' + FAM; ctx.fillStyle = C.text; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.beginPath();
      const labels = [];
      for (let g = Math.ceil(lo / step); g * step <= hi; g++) {
        const y = Math.round(yOf(g * step)) + 0.5;
        if (y < 8 || y > plotH - 4) continue;
        ctx.moveTo(0, y); ctx.lineTo(plotW, y); labels.push([y, g * step]);
      }
      ctx.stroke();
      ctx.fillStyle = C.border; ctx.fillRect(plotW, 0, 1, h); ctx.fillRect(0, plotH, w, 1);
      ctx.fillStyle = C.text;
      for (const [y, v] of labels) ctx.fillText('$' + U.compact(v), plotW + 8, y);
      const upTrend = pts[pts.length - 1].v >= pts[0].v;
      const col = upTrend ? C.up : C.down;
      const grad = ctx.createLinearGradient(0, top, 0, plotH);
      grad.addColorStop(0, upTrend ? 'rgba(22,199,132,0.18)' : 'rgba(234,57,67,0.18)');
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.beginPath();
      pts.forEach((p, i) => (i ? ctx.lineTo(xOf(i), yOf(p.v)) : ctx.moveTo(xOf(i), yOf(p.v))));
      ctx.strokeStyle = col; ctx.lineWidth = 1.6; ctx.lineJoin = 'round'; ctx.stroke();
      ctx.lineTo(xOf(pts.length - 1), plotH); ctx.lineTo(xOf(0), plotH); ctx.closePath();
      ctx.fillStyle = grad; ctx.fill();
      // time labels
      ctx.textAlign = 'center'; ctx.fillStyle = C.text;
      const spanT = pts[pts.length - 1].t - pts[0].t;
      const nL = Math.max(2, Math.floor(plotW / 120));
      for (let j = 0; j <= nL; j++) {
        const i = Math.round((j / nL) * (pts.length - 1));
        const t = pts[i].t;
        const x = U.clamp(xOf(i), 24, plotW - 24);
        ctx.fillText(spanT > 2 * 864e5 ? U.dayMon(t) : U.hm(t), x, plotH + bottomH / 2 + 1);
      }
      // hover
      const m = this.mouse;
      if (m && m.x < plotW && m.y < plotH) {
        const i = U.clamp(Math.round(((m.x - 4) / (plotW - 8)) * (pts.length - 1)), 0, pts.length - 1);
        const x = Math.round(xOf(i)) + 0.5, y = yOf(pts[i].v);
        ctx.setLineDash([3, 3]); ctx.strokeStyle = C.cross;
        ctx.beginPath(); ctx.moveTo(x, top - 6); ctx.lineTo(x, plotH); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = col; ctx.beginPath(); ctx.arc(x, y, 3, 0, Math.PI * 2); ctx.fill();
        const l1 = U.usd(pts[i].v), l2 = U.dateLong(pts[i].t) + ' ' + U.hm(pts[i].t);
        ctx.font = '600 11px ' + FAM;
        const bw = Math.max(ctx.measureText(l1).width, ctx.measureText(l2).width) + 18;
        const bx = x + bw + 12 > plotW ? x - bw - 8 : x + 8;
        ctx.fillStyle = C.label; roundRect(ctx, bx, top, bw, 36, 3); ctx.fill();
        ctx.textAlign = 'left'; ctx.fillStyle = C.bright; ctx.fillText(l1, bx + 9, top + 12);
        ctx.font = '10.5px ' + FAM; ctx.fillStyle = C.text; ctx.fillText(l2, bx + 9, top + 26);
      }
    }
  }

  /* ======================================================================
     Depth chart (cumulative order book)
     ====================================================================== */
  class DepthChart {
    constructor(cv, eng) {
      this.cv = cv; this.eng = eng; this.mouse = null;
      new ResizeObserver(() => this.draw()).observe(cv.parentElement);
      cv.addEventListener('mousemove', (e) => { const r = cv.getBoundingClientRect(); this.mouse = { x: e.clientX - r.left, y: e.clientY - r.top }; this.draw(); });
      cv.addEventListener('mouseleave', () => { this.mouse = null; this.draw(); });
    }
    draw() {
      if (this.cv.offsetParent === null) return;
      const S = prep(this.cv);
      const b = this.eng.book;
      if (!S || !b) return;
      const { ctx, w, h } = S;
      ctx.fillStyle = C.bg; ctx.fillRect(0, 0, w, h);
      const axisW = 64, bottomH = 22, top = 16;
      const plotW = w - axisW, plotH = h - bottomH;
      const pMin = b.bids[b.bids.length - 1].p, pMax = b.asks[b.asks.length - 1].p;
      const maxC = Math.max(b.bidTotal, b.askTotal) * 1.1;
      const xOf = (p) => ((p - pMin) / (pMax - pMin)) * plotW;
      const yOf = (c) => plotH - (c / maxC) * (plotH - top);
      const side = (levels, fill, stroke, dir) => {
        ctx.beginPath();
        ctx.moveTo(xOf(levels[0].p), plotH);
        let prevY = plotH;
        for (const l of levels) {
          const x = xOf(l.p), y = yOf(l.cum);
          ctx.lineTo(x, prevY); ctx.lineTo(x, y); prevY = y;
        }
        ctx.lineTo(dir < 0 ? 0 : plotW, prevY);
        ctx.strokeStyle = stroke; ctx.lineWidth = 1.4; ctx.stroke();
        ctx.lineTo(dir < 0 ? 0 : plotW, plotH); ctx.closePath();
        ctx.fillStyle = fill; ctx.fill();
      };
      side(b.bids, 'rgba(22,199,132,0.16)', C.up, -1);
      side(b.asks, 'rgba(234,57,67,0.16)', C.down, 1);
      const mx = Math.round(xOf(b.mid)) + 0.5;
      ctx.setLineDash([2, 3]); ctx.strokeStyle = C.cross; ctx.beginPath(); ctx.moveTo(mx, top - 4); ctx.lineTo(mx, plotH); ctx.stroke(); ctx.setLineDash([]);
      ctx.font = '11px ' + FAM; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = C.bright;
      ctx.fillText('Mid ' + U.num(b.mid, b.dec + 1), mx, top - 6 < 8 ? 8 : top - 6);
      ctx.fillStyle = C.border; ctx.fillRect(plotW, 0, 1, h); ctx.fillRect(0, plotH, w, 1);
      ctx.fillStyle = C.text; ctx.textAlign = 'left';
      for (let j = 0; j <= 4; j++) { const c = (maxC / 1.1) * (j / 4); const y = yOf(c); if (y < 10) continue; ctx.fillText(U.compact(c), plotW + 8, y); }
      ctx.textAlign = 'center';
      for (let j = 0; j <= 4; j++) { const p = pMin + ((pMax - pMin) * j) / 4; ctx.fillText(U.num(p, b.dec), U.clamp(xOf(p), 30, plotW - 30), plotH + bottomH / 2 + 1); }
      const m = this.mouse;
      if (m && m.x < plotW && m.y < plotH) {
        const p = pMin + (m.x / plotW) * (pMax - pMin);
        const levels = p < b.mid ? b.bids : b.asks;
        let cum = 0;
        for (const l of levels) { if ((p < b.mid && l.p >= p) || (p >= b.mid && l.p <= p)) cum = l.cum; }
        const l1 = 'Price ' + U.num(p, b.dec), l2 = 'Cumulative ' + U.num(cum, 0) + ' ALD';
        ctx.font = '11px ' + FAM;
        const bw = Math.max(ctx.measureText(l1).width, ctx.measureText(l2).width) + 18;
        const bx = m.x + bw + 12 > plotW ? m.x - bw - 8 : m.x + 8;
        ctx.setLineDash([3, 3]); ctx.strokeStyle = C.cross; ctx.beginPath(); ctx.moveTo(Math.round(m.x) + 0.5, top); ctx.lineTo(Math.round(m.x) + 0.5, plotH); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = C.label; roundRect(ctx, bx, top + 6, bw, 36, 3); ctx.fill();
        ctx.textAlign = 'left'; ctx.fillStyle = C.bright; ctx.fillText(l1, bx + 9, top + 18);
        ctx.fillStyle = p < b.mid ? C.up : C.down; ctx.fillText(l2, bx + 9, top + 32);
      }
    }
  }

  function drawSpark(cv, values) {
    if (cv.offsetParent === null) return;
    const S = prep(cv);
    if (!S || values.length < 2) return;
    const { ctx, w, h } = S;
    ctx.clearRect(0, 0, w, h);
    let lo = Math.min(...values), hi = Math.max(...values);
    if (hi - lo < 1e-12) { hi += 1; lo -= 1; }
    const up = values[values.length - 1] >= values[0];
    ctx.beginPath();
    values.forEach((v, i) => { const x = (i / (values.length - 1)) * (w - 2) + 1, y = h - 2 - ((v - lo) / (hi - lo)) * (h - 4); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.strokeStyle = up ? C.up : C.down; ctx.lineWidth = 1.3; ctx.stroke();
  }

  Object.assign(window.ALD, { PriceChart, AreaChart, DepthChart, drawSpark });
})();
