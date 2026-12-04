/* ALD Markets — centralized market simulation engine.
   Single source of truth for price, OHLCV history, trades, order book, order flow, the simulated
   account and the NEUTRAL / BULL / TANK state machine. UI components only read from this object.

   Time: the engine runs on real wall-clock time (Date.now()) at a strict 1:1 ratio. Independent
   loops drive price quotes, public executions and order-book refreshes; none of them advance the
   clock — they all read it. */
(function () {
  'use strict';
  const { U, Names } = window.ALD;

  const TF = { '1m': 6e4, '5m': 3e5, '15m': 9e5, '1H': 36e5, '4H': 144e5, '1D': 864e5 };
  const TF_KEYS = Object.keys(TF);
  // 15m / 1H keep enough candles to cover the whole demo history (inception → today).
  const TF_MAX = { '1m': 1600, '5m': 600, '15m': 3100, '1H': 800, '4H': 450, '1D': 360 };
  const DAY = 864e5;
  const SCHEMA = 4;
  const MAX_FILL = 7 * DAY;     // longest gap reconstructed after the tab was hidden / closed
  const LEDGER_MAX = 500;

  const PRICE_FLOOR = 1e-4;     // positive floor — price can never reach zero
  const PRICE_SOFT_CAP = 2e5;   // growth decays progressively above this level
  const PRICE_HARD_CAP = 1e7;   // absolute numerical ceiling
  const REF_PRICE = 2.5;        // price at which the size bands below apply unscaled
  const BOOK_LEVELS = 20;
  const ALD_UNITS = 1e6;        // ALD accounting precision (6 dp, integer units)

  const SIZE_CLASSES = [
    { key: 'retail', label: 'Retail', lo: 10, hi: 500 },
    { key: 'standard', label: 'Standard', lo: 500, hi: 5000 },
    { key: 'high', label: 'High-volume', lo: 5000, hi: 25000 },
    { key: 'whale', label: 'Whale', lo: 25000, hi: 150000 }
  ];

  // Per-real-second dynamics (all calibrated for 1:1 real time).
  //   sigma  — diffusion (log-price per √s)        drift — log-drift per second
  //   revert — pull toward the moving local reference (Neutral only); refTau — reference lag (s)
  //   tradeMean — mean seconds between public executions (before clustering)
  // Price movement and transaction frequency are calibrated separately: drift/sigma/impact set how
  // far the price travels, tradeMean sets how many executions print.
  const MODEL = {
    NEUTRAL: { drift: 0, sigma: 0.0003, revert: 0.004, refTau: 600, tradeMean: 3.1, tick: [300, 800], spreadMul: 1, impactMul: 1,
      sizeW: { buy: [0.64, 0.27, 0.075, 0.015], sell: [0.64, 0.27, 0.075, 0.015] } },
    BULL: { drift: 0.0006, sigma: 0.0009, revert: 0, refTau: 20, tradeMean: 1.3, tick: [280, 650], spreadMul: 1.3, impactMul: 1.15,
      sizeW: { buy: [0.42, 0.33, 0.17, 0.08], sell: [0.74, 0.23, 0.03, 0] } },
    TANK: { drift: -0.00064, sigma: 0.00095, revert: 0, refTau: 20, tradeMean: 1.3, tick: [280, 650], spreadMul: 1.45, impactMul: 1.15,
      sizeW: { buy: [0.74, 0.23, 0.03, 0], sell: [0.42, 0.33, 0.17, 0.08] } }
  };
  const CLUSTER_P = 0.12;       // chance the next print follows almost immediately (split fills)
  const IMPACT_K = 0.0012;      // order-flow impact scale (small for retail, larger for whales)

  // Sub-regimes inside each state so trends are never straight lines. Bull and Tank are exact
  // mirrors: same weights, durations and drift multipliers; buy share inverted.
  // Corrections (pullback / relief) keep the count of prints one-sided but flip the size mix:
  // a few large counter-trend orders (profit-taking / short-covering) move the price against the
  // trend while the many small trend-side prints continue — so buy share stays ~92% in Bull.
  const PHASES = {
    NEUTRAL: [
      { name: 'range', w: 0.86, dur: [20, 60], drift: 0, vol: 1, buyP: 0.5 },
      { name: 'lift', w: 0.07, dur: [6, 18], driftAbs: 0.00025, vol: 1.2, buyP: 0.56 },
      { name: 'dip', w: 0.07, dur: [6, 18], driftAbs: -0.00025, vol: 1.2, buyP: 0.44 }
    ],
    BULL: [
      { name: 'surge', w: 0.22, dur: [10, 25], drift: 1.9, vol: 1.2, buyP: 0.98 },
      { name: 'trend', w: 0.40, dur: [20, 50], drift: 1.15, vol: 1.0, buyP: 0.96 },
      { name: 'consolidate', w: 0.18, dur: [12, 30], drift: 0, vol: 0.8, buyP: 0.9 },
      { name: 'pullback', w: 0.20, dur: [15, 40], drift: -1.7, vol: 1.15, buyP: 0.8, flip: true }
    ],
    TANK: [
      { name: 'capitulation', w: 0.22, dur: [10, 25], drift: 1.9, vol: 1.2, buyP: 0.02 },
      { name: 'trend', w: 0.40, dur: [20, 50], drift: 1.15, vol: 1.0, buyP: 0.04 },
      { name: 'stabilise', w: 0.18, dur: [12, 30], drift: 0, vol: 0.8, buyP: 0.1 },
      { name: 'relief', w: 0.20, dur: [15, 40], drift: -1.7, vol: 1.15, buyP: 0.2, flip: true }
    ]
  };

  const qtyScale = (p) => U.clamp(Math.pow(REF_PRICE / p, 0.65), 0.02, 50);
  const REF_SUPPLY = 1e8;       // circulating supply at which the size bands above apply unscaled

  // Demonstration scenario: synthetic history from the inception date to the moment the
  // scenario is initialised. Prices are given at the default $0.80 start price
  // (portfolio $50,000 → $80,000 on 100,000 ALD) and scale with the configured start price.
  const SCENARIO = {
    id: 'demo-2026-11-03',
    history: 2,                 // version of the synthetic history (older saves are re-based on load)
    inception: [2026, 10, 3],   // 3 Nov 2026 (month is 0-based)
    seed: 20261103,
    refEnd: 0.80,
    // Path knots [days after inception, price]. The guidance values sit on their dates (whole days);
    // the points in between shape three corrections (≈ −7 %, −10 %, −8 %), the sideways ranges
    // that follow them, and the pauses inside the advances.
    knots: [
      [0, 0.500], [0.7, 0.503], [1.4, 0.509], [2, 0.515], [2.7, 0.519], [3.4, 0.531], [4, 0.540], [4.3, 0.540],
      [5.1, 0.527], [5.7, 0.515], [6, 0.511], [6.4, 0.511], [7.0, 0.512], [7.45, 0.510], [8, 0.520],
      [9, 0.541], [10, 0.565], [10.55, 0.573], [11.05, 0.577], [11.8, 0.606], [12, 0.610], [12.05, 0.611],
      [12.4, 0.598], [12.6, 0.602], [13, 0.584], [13.5, 0.567], [14, 0.555], [14.35, 0.552], [14.9, 0.558], [15.35, 0.554], [15.7, 0.559], [16, 0.570],
      [17, 0.601], [18, 0.635], [18.5, 0.642], [19.05, 0.645], [20, 0.675], [20.65, 0.684], [21.3, 0.688], [22, 0.700], [22.25, 0.703],
      [22.9, 0.684], [23.45, 0.657], [24, 0.650], [24.2, 0.648], [24.75, 0.654], [25.3, 0.652], [26, 0.670],
      [27, 0.695], [28, 0.725], [28.45, 0.733], [29, 0.740], [30, 0.775], [31, 0.800]
    ],
    // [fromDay, toDay, volatility ×, volume ×]: sideways ranges trade quietly, corrections a little more actively.
    regimes: [
      [0, 1.4, 0.6, 0.75], [2.1, 2.9, 0.6, 0.75], [4.3, 6.0, 0.9, 1.2], [6.1, 7.7, 0.55, 0.7], [10.4, 11.1, 0.6, 0.75],
      [12.05, 14.0, 1.2, 1.25], [14.1, 15.8, 0.55, 0.7], [18.4, 19.2, 0.6, 0.75], [20.5, 21.4, 0.6, 0.75],
      [22.25, 24.0, 1.15, 1.2], [24.1, 25.5, 0.55, 0.7], [28.3, 29.0, 0.65, 0.8]
    ]
  };
  // Shape-preserving (monotone) cubic through the knots: smooth turns, no overshoot,
  // flat where neighbouring knots are level.
  function pchip(pts) {
    const n = pts.length, X = pts.map((p) => p[0]), Y = pts.map((p) => p[1]);
    if (n < 2) return () => Y[0];
    const h = [], dl = [], m = new Array(n).fill(0);
    for (let i = 0; i < n - 1; i++) { h[i] = X[i + 1] - X[i]; dl[i] = (Y[i + 1] - Y[i]) / h[i]; }
    if (n === 2) m[0] = m[1] = dl[0];
    else {
      for (let i = 1; i < n - 1; i++) {
        if (dl[i - 1] * dl[i] <= 0) continue;
        const w1 = 2 * h[i] + h[i - 1], w2 = h[i] + 2 * h[i - 1];
        m[i] = (w1 + w2) / (w1 / dl[i - 1] + w2 / dl[i]);
      }
      const end = (h0, h1, d0, d1) => {
        let s = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
        if (Math.sign(s) !== Math.sign(d0)) s = 0;
        else if (Math.sign(d0) !== Math.sign(d1) && Math.abs(s) > Math.abs(3 * d0)) s = 3 * d0;
        return s;
      };
      m[0] = end(h[0], h[1], dl[0], dl[1]);
      m[n - 1] = end(h[n - 2], h[n - 3], dl[n - 2], dl[n - 3]);
    }
    return (t) => {
      if (t <= X[0]) return Y[0];
      if (t >= X[n - 1]) return Y[n - 1];
      let lo = 0, hi = n - 2;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (X[mid] <= t) lo = mid; else hi = mid - 1; }
      const i = lo, s = (t - X[i]) / h[i], s2 = s * s, s3 = s2 * s;
      return (2 * s3 - 3 * s2 + 1) * Y[i] + (s3 - 2 * s2 + s) * h[i] * m[i] + (3 * s2 - 2 * s3) * Y[i + 1] + (s3 - s2) * h[i] * m[i + 1];
    };
  }
  // Volatility / volume multipliers of the scenario regimes at a point in time (ramped edges).
  function regimeAt(day) {
    let v = 1, q = 1;
    for (const [a, b, fv, fq] of SCENARIO.regimes) {
      const w = U.clamp(Math.min(day - a, b - day) / 0.12 + 0.5, 0, 1);
      v += (fv - 1) * w; q += (fq - 1) * w;
    }
    return { v, q };
  }
  // Day boundary that is 3 Nov in both local time and UTC (so no candle is dated earlier).
  const inceptionTime = () => {
    const [y, m, d] = SCENARIO.inception;
    return Math.max(new Date(y, m, d).getTime(), Date.UTC(y, m, d));
  };
  function seededRng(seed) {     // mulberry32
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function roundQty(q, ci) {
    const r = Math.random();
    if (r < 0.22) {
      const unit = [5, 50, 250, 1000][ci];
      const n = Math.round(q / unit) * unit;
      if (n >= unit) return n;
    }
    if (r < 0.42 && q >= 20) return Math.round(q);
    return Math.max(0.01, Math.round(q * 100) / 100);
  }

  function blankSeries() { const s = {}; for (const k of TF_KEYS) s[k] = []; return s; }
  const cents = (v) => Math.round(v * 100);
  const units = (q) => Math.round(q * ALD_UNITS);

  class Engine {
    constructor(settings) {
      this.settings = settings;
      this.ls = {};
      this.running = false;
      this.mode = 'NEUTRAL';
      this.accountId = null;
      this.ledger = [];
      this.st = { x: 0, ref: 0, mom: 0, vm: 1 };
      this.tickTimer = null;
      this.tradeTimer = null;
      this.bookTimer = null;
      this.tickMs = 0;
      this._quiet = false;
    }

    on(ev, fn) { (this.ls[ev] || (this.ls[ev] = [])).push(fn); }
    emit(ev, data) {
      if (this._quiet && ev !== 'resync') return;
      const a = this.ls[ev];
      if (!a) return;
      for (const fn of a) { try { fn(data); } catch (e) { console.error(e); } }
    }
    // The one clock every component reads.
    now() { return Date.now(); }

    /* ---------------- initialisation ---------------- */
    initFresh() {
      const s = this.settings;
      this.price = U.clamp(s.startPrice, PRICE_FLOOR, PRICE_HARD_CAP);
      this.simTime = this.now();
      this.account = { ald: units(s.startHoldings) / ALD_UNITS, usd: cents(s.startUsd) / 100, avgCost: s.avgCost, realized: 0 };
      if (!this.accountId) this.accountId = 'ALD-' + U.hex(4) + '-' + U.hex(4);
      this.ledger = [];
      this.mode = 'NEUTRAL';
      this.series = this.generateHistory(this.price, this.simTime);
      this.trades = [];
      this.flow = [];
      this.book = null;
      this._resetDynamics();
      this._seedTrades();
      this._updateBook(0.5);
    }

    reset() {
      this.initFresh();
      this.emit('reset');
      this.emit('mode', { mode: this.mode, prev: null });
      this.emit('account', null);
      this.emit('tick');
    }

    _resetDynamics() {
      this.st = { x: Math.log(this.price), ref: Math.log(this.price), mom: 0, vm: 1 };
      this.impact = 0;
      this.phase = PHASES[this.mode][0];
      this.phaseLeft = U.rand(this.phase.dur[0], this.phase.dur[1]);
      this.lastReal = performance.now();
      this.bn = null; this.an = null; this.walls = [];
      this.prevPrice = this.price;
    }

    // Order sizes (and book depth) scale with price and with circulating supply, so turnover stays
    // proportionate to the size of the market. Price impact depends only on size ÷ depth, so
    // market movement is unchanged by this scaling.
    _qs(p) { return qtyScale(p) * U.clamp((this.settings.supply || REF_SUPPLY) / REF_SUPPLY, 1e-4, 1e4); }

    // Synthetic history for the demonstration scenario: growth in cycles (advances, corrections,
    // sideways ranges) from the inception date (3 Nov 2026) to the start price at initialisation.
    // Deterministic (fixed seed): the same scenario always produces the same history.
    // 15-minute steps up to ~27 h ago, then 1-minute candles built with the live Neutral dynamics
    // at 1-second steps. A small linear correction pins the first open and the last close exactly.
    generateHistory(endPrice, now) {
      const rng = seededRng(SCENARIO.seed);
      const mr = Math.random, ug = U.gauss;
      Math.random = rng;
      U.gauss = () => {                       // seeded, no cached spare
        let u, v, s;
        do { u = rng() * 2 - 1; v = rng() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
        return u * Math.sqrt((-2 * Math.log(s)) / s);
      };
      try { return this._buildHistory(endPrice, now); } finally { Math.random = mr; U.gauss = ug; }
    }
    _buildHistory(endPrice, now) {
      const P = MODEL.NEUTRAL;
      const sig = P.sigma * this.settings.neutralVol;
      const tEnd = Math.floor(now / 6e4) * 6e4;
      let t0 = inceptionTime();
      if (!(t0 < tEnd - 2 * DAY)) t0 = Math.floor((tEnd - 31 * DAY) / 9e5) * 9e5; // device clock before the scenario
      const t1 = Math.max(t0, Math.floor((tEnd - 1640 * 6e4) / 9e5) * 9e5);

      // scenario path (log price): smooth curve through the knots, ending at the start price
      const sp0 = this.settings.startPrice;
      const k = (U.isNum(sp0) && sp0 > 0 ? sp0 : endPrice) / SCENARIO.refEnd;
      const pts = SCENARIO.knots.map(([d, p]) => [t0 + d * DAY, Math.log(p * k)]).filter(([t]) => t < tEnd - 12 * 36e5);
      pts.push([tEnd, Math.log(endPrice)]);
      const A = pchip(pts);

      const raw = [];
      // 15-minute section: deviation from the scenario path = mean-reverting noise + a slow "mood"
      // term that produces small pullbacks and pushes; quieter in sideways ranges.
      let d = 0, mood = 0;
      const s15 = 0.0022, sub = 5, ss = s15 / Math.sqrt(sub), kRev = 0.035;
      for (let t = t0; t < t1; t += 9e5) {
        const g = regimeAt((t + 45e4 - t0) / DAY);
        const o = A(t) + d; let h = o, l = o, x = o;
        mood = mood * 0.985 + U.gauss() * 0.00005 * g.v;
        for (let i = 1; i <= sub; i++) {
          d += mood / sub + ss * g.v * U.fat() - (kRev / sub) * d;
          x = A(t + (i * 9e5) / sub) + d;
          if (x > h) h = x; if (x < l) l = x;
        }
        h += Math.abs(U.gauss()) * ss * g.v * 0.45; l -= Math.abs(U.gauss()) * ss * g.v * 0.45;
        raw.push({ t, o, h, l, c: x, dur: 900, ret: Math.abs(x - o) / s15, vq: g.q, fine: false });
      }

      // 1-minute section: live Neutral dynamics, carried along the anchor path with a gentle pull.
      const x1 = raw.length ? raw[raw.length - 1].c : A(t1);
      const st = { x: x1, ref: x1, mom: 0, vm: 1 };
      const s1 = sig * Math.sqrt(60), kPull = 1 / (4 * 3600);
      let aPrev = A(t1);
      for (let t = t1; t < tEnd; t += 6e4) {
        const o = st.x; let h = o, l = o;
        for (let i = 1; i <= 60; i++) {
          const a = A(t + i * 1000);
          st.x += this._evolve(st, 1, P, sig, 0) + (a - aPrev) - kPull * (st.x - a);
          st.ref += a - aPrev;
          aPrev = a;
          if (st.x > h) h = st.x; if (st.x < l) l = st.x;
        }
        const w = sig * 0.55;
        h += Math.abs(U.gauss()) * w; l -= Math.abs(U.gauss()) * w;
        raw.push({ t, o, h, l, c: st.x, dur: 60, ret: Math.abs(st.x - o) / s1, fine: true });
      }

      // pin both ends exactly: first open = anchor at inception, last close = start price
      const x0 = raw.length ? raw[0].o : A(t0), xe = raw.length ? raw[raw.length - 1].c : Math.log(endPrice);
      const e0 = A(t0) - x0, e1 = Math.log(endPrice) - xe, span = Math.max(1, tEnd - t0);
      const corr = (t) => e0 + (e1 - e0) * (t - t0) / span;

      const lam = this._tradeRate('NEUTRAL');
      const eq = this._expectedQty('NEUTRAL');
      const series = blankSeries();
      const coarse = ['15m', '1H', '4H', '1D'];
      const add = (k, c) => {
        const ms = TF[k], b = Math.max(t0, Math.floor(c.t / ms) * ms), arr = series[k], last = arr[arr.length - 1];
        if (last && last.t === b) {
          if (c.h > last.h) last.h = c.h; if (c.l < last.l) last.l = c.l;
          last.c = c.c; last.v += c.v; last.q += c.q; last.n += c.n;
        } else arr.push({ t: b, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v, q: c.q, n: c.n });
      };
      for (const r of raw) {
        const te = r.t + r.dur * 1000, tm = r.t + r.dur * 500;
        const c = { t: r.t, o: Math.exp(r.o + corr(r.t)), h: Math.exp(r.h + corr(tm)), l: Math.exp(r.l + corr(tm)), c: Math.exp(r.c + corr(te)) };
        c.h = Math.max(c.h, c.o, c.c); c.l = Math.min(c.l, c.o, c.c);
        const n = Math.max(0, Math.round(lam * r.dur * (r.vq || 1) * U.lognorm(0, 0.25) * (0.7 + 0.45 * Math.min(r.ret, 4))));
        c.v = n > 0 ? n * eq * this._qs(c.c) * U.lognorm(-0.05, 0.4) : 0;
        c.q = c.v * (c.h + c.l + c.c) / 3;
        c.n = n;
        for (const k of r.fine ? TF_KEYS : coarse) add(k, c);
      }
      for (const k of TF_KEYS) if (series[k].length > TF_MAX[k]) series[k].splice(0, series[k].length - TF_MAX[k]);
      return series;
    }

    // Expected public executions per real second for a state (includes clustered prints).
    _tradeRate(mode) {
      const mean = CLUSTER_P * 0.325 + (1 - CLUSTER_P) * MODEL[mode].tradeMean;
      return U.clamp(this.settings.tradeFreq || 1, 0.2, 4) / mean;
    }
    _expectedQty(mode) {
      const w = MODEL[mode].sizeW.buy;
      let tot = 0, ws = 0;
      for (let i = 0; i < 4; i++) {
        const C = SIZE_CLASSES[i];
        let m = 0;
        for (let k = 0; k < 400; k++) m += C.lo * Math.pow(C.hi / C.lo, Math.pow(Math.random(), 1.5));
        tot += w[i] * (m / 400); ws += w[i];
      }
      return tot / ws;
    }

    _seedTrades() {
      const nowRt = performance.now(), now = this.now();
      const one = this.series['1m'];
      let age = 0;
      const list = [];
      for (let i = 0; i < 30; i++) {
        age += this._nextTradeDelay('NEUTRAL') / 1000;
        const t = now - age * 1000;
        const c = this._candleAt('1m', t);
        const px = c ? c.l + Math.random() * (c.h - c.l) : this.price;
        const side = Math.random() < 0.5 ? 1 : -1;
        const ci = U.pickW(MODEL.NEUTRAL.sizeW.buy);
        const tr = this._makeTrade(side, ci, px, Math.round(t));
        list.push(tr);
        this.flow.unshift({ rt: nowRt - age * 1000, side, value: tr.value, cls: ci });
      }
      this.trades = list;
    }

    _candleAt(tf, t) {
      const arr = this.series[tf];
      let lo = 0, hi = arr.length - 1, ans = null;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid].t <= t) { ans = arr[mid]; lo = mid + 1; } else hi = mid - 1;
      }
      return ans;
    }
    // Price at time t: close of the last candle that finished at or before t.
    _priceAt(tf, t) {
      const arr = this.series[tf], ms = TF[tf];
      let lo = 0, hi = arr.length - 1, ans = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid].t + ms <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
      }
      return ans >= 0 ? arr[ans].c : (arr.length ? arr[0].o : this.price);
    }

    /* ---------------- persistence ---------------- */
    serialize() {
      const r = (v) => +v.toPrecision(10);
      const ser = {};
      for (const k of TF_KEYS) {
        ser[k] = this.series[k].map((c) => [c.t, r(c.o), r(c.h), r(c.l), r(c.c), Math.round(c.v * 100) / 100, Math.round(c.q * 100) / 100, c.n]);
      }
      return {
        v: SCHEMA, scenario: SCENARIO.id, history: SCENARIO.history, savedAt: Date.now(), price: r(this.price), simTime: Math.round(this.simTime), mode: this.mode,
        account: { ...this.account }, accountId: this.accountId, series: ser,
        trades: this.trades.slice(0, 60), ledger: this.ledger.slice(0, LEDGER_MAX)
      };
    }

    restore(d) {
      try {
        if (!d || (d.v !== SCHEMA && d.v !== 3)) return false;
        if (!(U.isNum(d.price) && d.price >= PRICE_FLOOR && d.price <= PRICE_HARD_CAP)) return false;
        if (!U.isNum(d.simTime)) return false;
        const a = d.account;
        if (!a || !U.isNum(a.ald) || !U.isNum(a.usd) || !U.isNum(a.avgCost) || a.ald < 0 || a.usd < 0 || a.avgCost < 0) return false;
        if (a.realized != null && !U.isNum(a.realized)) return false;
        if (typeof d.accountId !== 'string' || !/^ALD-[0-9A-F]{4}-[0-9A-F]{4}$/.test(d.accountId)) return false;
        const series = blankSeries();
        for (const k of TF_KEYS) {
          const rows = d.series && d.series[k];
          if (!Array.isArray(rows) || rows.length < (k === '1m' ? 120 : 2) || rows.length > TF_MAX[k] + 5) return false;
          let prevT = -Infinity;
          for (const row of rows) {
            if (!Array.isArray(row) || row.length !== 8) return false;
            for (const v of row) if (!U.isNum(v)) return false;
            const [t, o, h, l, c, v, q, n] = row;
            if (t <= prevT || o <= 0 || c <= 0 || l <= 0 || h < l || v < 0 || q < 0 || n < 0) return false;
            prevT = t;
            series[k].push({ t, o, h: Math.max(h, o, c), l: Math.min(l, o, c), c, v, q, n });
          }
        }
        const one = series['1m'];
        if (d.simTime < one[one.length - 1].t) return false;
        let trades = Array.isArray(d.trades) ? d.trades.filter((t) => t && typeof t.id === 'string' && typeof t.user === 'string' &&
          (t.side === 1 || t.side === -1) && U.isNum(t.qty) && U.isNum(t.price) && U.isNum(t.value) && U.isNum(t.t) && U.isNum(t.cls)).slice(0, 60) : [];
        const ledger = Array.isArray(d.ledger) ? d.ledger.filter((x) => x && typeof x.id === 'string' && x.type === 'SELL' &&
          U.isNum(x.qty) && U.isNum(x.price) && U.isNum(x.gross) && U.isNum(x.fee) && U.isNum(x.net) && U.isNum(x.t) && U.isNum(x.realized)).slice(0, LEDGER_MAX) : [];

        // Sessions saved by the earlier accelerated clock can sit ahead of real time. Shift the
        // whole market history back by whole days (keeps every candle boundary aligned).
        let simTime = d.simTime;
        const now = this.now();
        if (simTime > now + 1000) {
          const shift = Math.ceil((simTime - now) / DAY) * DAY;
          for (const k of TF_KEYS) for (const c of series[k]) c.t -= shift;
          trades = trades.map((t) => ({ ...t, t: t.t - shift }));
          simTime -= shift;
        }
        this.historyRebased = false;
        if (d.scenario === SCENARIO.id && d.history !== SCENARIO.history) { this._rebaseHistory(series); this.historyRebased = true; }

        this.series = series;
        this.price = one[one.length - 1].c;
        this.simTime = simTime;
        this.account = { ald: units(a.ald) / ALD_UNITS, usd: cents(a.usd) / 100, avgCost: a.avgCost, realized: cents(a.realized || 0) / 100 };
        this.accountId = d.accountId;
        this.ledger = ledger;
        this.trades = trades;
        const nowRt = performance.now();
        this.flow = trades.slice().reverse().map((t) => ({ rt: nowRt - Math.max(0, simTime - t.t), side: t.side, value: t.value, cls: t.cls }));
        this.mode = this.settings.resumeScenario && MODEL[d.mode] ? d.mode : 'NEUTRAL';
        this._resetDynamics();
        this._updateBook(0.5);
        return true;
      } catch (e) {
        console.warn('Stored session rejected', e);
        return false;
      }
    }

    // A save made with an earlier version of the synthetic history: replace only the candles from
    // before the moment the live market took over (the seam), with the current history ending
    // exactly at the price the live market opened at. Live candles, price, account and
    // transactions after the seam are kept exactly as saved.
    _rebaseHistory(series) {
      const one = series['1m'], P0 = this.settings.startPrice;
      const same = (a, b) => Math.abs(a - b) <= Math.abs(b) * 1e-8;
      // The seam: the live market's first candle opens at the start price the history closed at.
      let i = 1;
      while (i < one.length && !(same(one[i].o, P0) && same(one[i - 1].c, P0))) i++;
      if (i >= one.length) i = 0;   // seam already older than the 1-minute window: join at its first candle
      const T = one[i].t, hist = this.generateHistory(one[i].o, T);
      const live = one.slice(i);
      for (const k of TF_KEYS) {
        const ms = TF[k], out = hist[k].filter((c) => c.t < T), last = out[out.length - 1];
        if (last && last.t + ms > T) {
          // the bucket that contains the seam: history part + the live minutes after it
          for (const c of live) {
            if (c.t >= last.t + ms) break;
            if (c.h > last.h) last.h = c.h; if (c.l < last.l) last.l = c.l;
            last.c = c.c; last.v += c.v; last.q += c.q; last.n += c.n;
          }
        }
        for (const c of series[k]) if (c.t >= T) out.push(c);
        if (out.length > TF_MAX[k]) out.splice(0, out.length - TF_MAX[k]);
        series[k] = out;
      }
    }

    /* ---------------- state machine ---------------- */
    // Direct selection: selecting the current state is a no-op (no restart, no reset).
    setMode(m) {
      if (!MODEL[m] || m === this.mode) return false;
      const prev = this.mode;
      this.mode = m;
      // Directional states open in their regular trend phase (not the surge) so the move builds gradually.
      this.phase = m === 'NEUTRAL' ? PHASES[m][0] : PHASES[m][1];
      this.phaseLeft = U.rand(this.phase.dur[0], this.phase.dur[1]);
      if (m === 'NEUTRAL') {
        // Re-anchor at the newly established level — never pull back toward an old price.
        this.st.ref = this.st.x;
        this.st.mom *= 0.25;
        this.impact *= 0.3;
      } else {
        this.st.mom = 0;
        this.impact *= 0.4;
      }
      if (this.running) {
        clearTimeout(this.tradeTimer);
        this.tradeTimer = setTimeout(() => this._tradeLoop(), U.rand(150, 500));
      }
      this.emit('mode', { mode: m, prev });
      return true;
    }

    _params() {
      const M = MODEL[this.mode], ph = this.phase || PHASES[this.mode][0], s = this.settings;
      const inten = this.mode === 'BULL' ? s.bullIntensity : this.mode === 'TANK' ? s.tankIntensity : 1;
      const volBase = this.mode === 'NEUTRAL' ? s.neutralVol : 0.7 + 0.3 * inten;
      return {
        drift: M.drift * inten * (ph.drift || 0) + (ph.driftAbs || 0) * s.neutralVol,
        sigma: M.sigma * volBase * ph.vol,
        revert: M.revert, refTau: M.refTau, buyP: ph.buyP, tick: M.tick,
        sizeW: ph.flip ? { buy: M.sizeW.sell, sell: M.sizeW.buy } : M.sizeW, impactMul: M.impactMul, spreadMul: M.spreadMul
      };
    }

    _updatePhase(dt) {
      this.phaseLeft -= dt;
      if (this.phaseLeft > 0) return;
      const list = PHASES[this.mode];
      let i = U.pickW(list.map((p) => p.w));
      // Avoid back-to-back counter-moves so directional scenarios stay decisively directional.
      if (this.phase && this.phase === list[3] && i === 3) i = 1;
      this.phase = list[i];
      this.phaseLeft = U.rand(this.phase.dur[0], this.phase.dur[1]);
    }

    /* ---------------- price dynamics ---------------- */
    // One step of the log-price model:
    // r = drift·dt − κ·(x − ref)·dt + momentum·dt + σ·volCluster·√dt·shock
    _evolve(st, dt, P, sigma, drift) {
      const z = U.fat();
      st.mom = st.mom * Math.exp(-dt / 4) + 0.15 * sigma * Math.sqrt(dt) * U.gauss();
      const r = drift * dt - P.revert * (st.x - st.ref) * dt + st.mom * dt + sigma * st.vm * Math.sqrt(dt) * z;
      st.vm += (1 - st.vm) * Math.min(1, dt / 18) + (Math.abs(z) > 2.3 ? 0.12 : 0);
      st.vm = U.clamp(st.vm, 0.6, 2.4);
      st.ref += (st.x - st.ref) * Math.min(1, dt / P.refTau);
      return r;
    }

    _barrier(r) {
      const x = this.st.x;
      if (r < 0) {
        const room = x - Math.log(PRICE_FLOOR);
        r *= U.clamp(room / Math.log(40), 0, 1);
      } else if (r > 0) {
        const room = Math.log(PRICE_SOFT_CAP) - x;
        r *= room > 0 ? U.clamp(room / Math.log(40), 0.03, 1) : 0.03;
      }
      return r;
    }

    // Bring the market up to the wall clock. A gap (hidden tab, closed page) is filled with a quiet
    // Neutral path at 10-second resolution — candles stay continuous, no executions are invented.
    _sync() {
      const now = this.now();
      const gap = now - this.simTime;
      if (gap > 5000) this._fillGap(this.simTime, now);
      if (now > this.simTime) this.simTime = now;
    }
    _fillGap(from, to) {
      if (to - from > MAX_FILL) from = to - MAX_FILL;
      const P = MODEL.NEUTRAL, sig = P.sigma * this.settings.neutralVol;
      const st = { x: this.st.x, ref: this.st.x, mom: 0, vm: 1 };
      const lam = this._tradeRate('NEUTRAL'), eq = this._expectedQty('NEUTRAL');
      this._quiet = true;
      for (let t = from + 10000; t <= to; t += 10000) {
        st.x += U.clamp(this._evolve(st, 10, P, sig, 0), -0.05, 0.05);
        const p = U.clamp(Math.exp(st.x), PRICE_FLOOR, PRICE_HARD_CAP);
        st.x = Math.log(p);
        this.simTime = t;
        this._applyPrice(p);
        const n = Math.round(lam * 10 * U.lognorm(0, 0.3));
        if (n > 0) { const q = n * eq * this._qs(p) * U.lognorm(-0.05, 0.4); this._addVol(q, q * p, n); }
      }
      this._quiet = false;
      this.price = Math.exp(st.x);
      this.st.x = st.x; this.st.ref = st.x; this.st.mom = 0;
      this.impact = 0;
      this.emit('resync');
    }

    step(nowRt) {
      let dt = (nowRt - this.lastReal) / 1000;
      this.lastReal = nowRt;
      if (!(dt > 0)) return;
      dt = Math.min(dt, 1); // dynamics never back-fill; the clock itself comes from Date.now()
      this._sync();
      this._updatePhase(dt);
      const P = this._params();

      let r = this._evolve(this.st, dt, P, P.sigma, P.drift);
      const rel = this.impact * Math.min(1, dt * 1.5);
      this.impact -= rel;
      r += rel;
      r = this._barrier(U.clamp(r, -0.04, 0.04));

      const prev = this.price;
      let np = Math.exp(this.st.x + r);
      if (!Number.isFinite(np) || np <= 0) np = prev;
      np = U.clamp(np, PRICE_FLOOR, PRICE_HARD_CAP);
      this.st.x = Math.log(np);
      this.prevPrice = prev;
      this.price = np;

      this._applyPrice(np);
      // Intra-tick excursion so wicks reflect the path between quote updates.
      const w = P.sigma * this.st.vm * Math.sqrt(dt) * 0.55;
      const hi = Math.max(prev, np) * Math.exp(Math.abs(U.gauss()) * w * (Math.random() < 0.5 ? 1 : 0.35));
      const lo = Math.min(prev, np) * Math.exp(-Math.abs(U.gauss()) * w * (Math.random() < 0.5 ? 1 : 0.35));
      this._extend(hi, Math.max(PRICE_FLOOR, lo));
      this.emit('tick');
    }

    _applyPrice(p) {
      const t = this.simTime;
      for (const k of TF_KEYS) {
        const arr = this.series[k], ms = TF[k], b = Math.floor(t / ms) * ms;
        const last = arr[arr.length - 1];
        if (!last || b > last.t) {
          const o = last ? last.c : p;
          arr.push({ t: b, o, h: Math.max(o, p), l: Math.min(o, p), c: p, v: 0, q: 0, n: 0 });
          if (arr.length > TF_MAX[k]) arr.splice(0, arr.length - TF_MAX[k]);
          this.emit('candle', k);
        } else {
          if (p > last.h) last.h = p;
          if (p < last.l) last.l = p;
          last.c = p;
        }
      }
    }
    _extend(hi, lo) {
      for (const k of TF_KEYS) {
        const arr = this.series[k], last = arr[arr.length - 1];
        if (!last) continue;
        if (hi > last.h) last.h = hi;
        if (lo < last.l) last.l = lo;
      }
    }
    _addVol(q, value, n = 1) {
      for (const k of TF_KEYS) {
        const arr = this.series[k], last = arr[arr.length - 1];
        if (!last) continue;
        last.v += q; last.q += value; last.n += n;
      }
    }

    /* ---------------- public executions ---------------- */
    _makeTrade(side, ci, refPx, t) {
      const C = SIZE_CLASSES[ci];
      let q = C.lo * Math.pow(C.hi / C.lo, Math.pow(Math.random(), 1.5)) * this._qs(refPx);
      q = roundQty(q, ci);
      const half = this.book ? this.book.spread / 2 : refPx * 0.00012;
      const depth = 250000 * this._qs(refPx);
      const slip = refPx * 0.0007 * Math.sqrt(q / depth);
      let px = refPx + side * (half * U.rand(0.6, 1.25) + slip) + U.gauss() * refPx * 0.00003;
      const d = U.priceDecimals(refPx);
      px = Math.max(PRICE_FLOOR, Math.round(px * Math.pow(10, d)) / Math.pow(10, d));
      const value = Math.round(q * px * 100) / 100;
      return {
        id: U.hex(4) + '-' + U.hex(4) + '-' + U.hex(4),
        t, user: Names.forClass(ci), side, qty: q, price: px, value, cls: ci
      };
    }

    _trade() {
      this._sync();
      this._applyPrice(this.price); // opens a new candle if a boundary passed since the last quote
      const P = this._params();
      const side = Math.random() < P.buyP ? 1 : -1;
      const ci = U.pickW(side > 0 ? P.sizeW.buy : P.sizeW.sell);
      const tr = this._makeTrade(side, ci, this.price, this.now()); // actual execution time
      this.trades.unshift(tr);
      if (this.trades.length > 60) this.trades.length = 60;
      this.flow.push({ rt: performance.now(), side, value: tr.value, cls: ci });
      if (this.flow.length > 300) this.flow.shift();
      // Candles are built from executions: trade prices extend the wick, quantities add volume.
      this._extend(tr.price, tr.price);
      this._addVol(tr.qty, tr.value);
      const depth = 250000 * this._qs(this.price);
      this.impact += side * IMPACT_K * Math.sqrt(tr.qty / depth) * P.impactMul;
      this._consume(side, tr.qty);
      this.emit('trade', tr);
    }

    // Randomized gap to the next print: lognormal around the state's mean (unit mean), with
    // occasional near-simultaneous prints and occasional multi-second lulls.
    _nextTradeDelay(mode = this.mode) {
      if (Math.random() < CLUSTER_P) return U.rand(150, 500);
      const mean = MODEL[mode].tradeMean * U.lognorm(-0.18, 0.6);
      return (Math.min(mean, MODEL[mode].tradeMean * 5) * 1000) / U.clamp(this.settings.tradeFreq || 1, 0.2, 4);
    }

    /* ---------------- order book ---------------- */
    _updateBook(dt) {
      const N = BOOK_LEVELS, p = this.price, P = this._params();
      const tick = Math.pow(10, -U.priceDecimals(p));
      let step = U.niceStep(p * 0.00028);
      if (step < tick) step = tick;
      const spreadPct = 0.00022 * P.spreadMul * (0.8 + 0.4 * this.st.vm) * U.rand(0.85, 1.15);
      const bid = Math.floor((p * (1 - spreadPct / 2)) / step) * step;
      let ask = Math.ceil((p * (1 + spreadPct / 2)) / step) * step;
      if (ask - bid < step * 0.999) ask = bid + step;

      if (!this.bn) {
        this.bn = new Float64Array(N); this.an = new Float64Array(N);
        for (let i = 0; i < N; i++) { this.bn[i] = U.lognorm(0, 0.5); this.an[i] = U.lognorm(0, 0.5); }
        this.bc = 1; this.ac = 1;
      }
      const a = Math.min(1, 0.3 * dt + 0.04);
      for (let i = 0; i < N; i++) {
        this.bn[i] += (U.lognorm(0, 0.55) - this.bn[i]) * a;
        this.an[i] += (U.lognorm(0, 0.55) - this.an[i]) * a;
      }
      // Liquidity consumed by aggressive orders is replenished over a few seconds.
      this.bc += (1 - this.bc) * Math.min(1, dt * 0.5);
      this.ac += (1 - this.ac) * Math.min(1, dt * 0.5);
      if (Math.random() < 0.03 * dt) {
        this.walls.push({ side: Math.random() < 0.5 ? 1 : -1, idx: U.randInt(4, N - 1), mul: U.rand(2.4, 5), life: U.rand(6, 25) });
      }
      for (const w of this.walls) w.life -= dt;
      this.walls = this.walls.filter((w) => w.life > 0);

      const tilt = (this.pressure() - 0.5) * 2;
      let bm = 1 + 0.3 * tilt, am = 1 - 0.3 * tilt;
      if (this.mode === 'BULL') { bm *= 1.5; am *= 0.6; }
      else if (this.mode === 'TANK') { bm *= 0.6; am *= 1.5; }
      const base = 3800 * this._qs(p);
      const bids = [], asks = [];
      let cb = 0, ca = 0;
      for (let i = 0; i < N; i++) {
        const shape = 0.5 + 0.1 * i;
        let wb = 1, wa = 1;
        for (const w of this.walls) if (w.idx === i) { if (w.side > 0) wb *= w.mul; else wa *= w.mul; }
        const top = i < 3 ? 1 : 0;
        const qb = base * shape * this.bn[i] * bm * wb * (top ? this.bc : 1);
        const qa = base * shape * this.an[i] * am * wa * (top ? this.ac : 1);
        cb += qb; ca += qa;
        bids.push({ p: bid - i * step, q: qb, cum: cb });
        asks.push({ p: ask + i * step, q: qa, cum: ca });
      }
      this.book = { bids, asks, bid, ask, spread: ask - bid, mid: (ask + bid) / 2, step, dec: Math.max(U.stepDecimals(step), 2), bidTotal: cb, askTotal: ca };
    }
    _consume(side, q) {
      if (!this.book) return;
      const topQ = side > 0 ? this.book.asks.slice(0, 3).reduce((s, l) => s + l.q, 0) : this.book.bids.slice(0, 3).reduce((s, l) => s + l.q, 0);
      const f = U.clamp(1 - (q / Math.max(1, topQ)) * 0.6, 0.25, 1);
      if (side > 0) this.ac *= f; else this.bc *= f;
    }

    /* ---------------- simulated account ---------------- */
    // Atomic ALD → USD conversion at the market price at this exact moment. Integer accounting:
    // ALD in 1e-6 units, USD in cents. Zero fees. Returns { ok, rec } or { ok:false, reason }.
    sellAld(qty) {
      if (typeof qty !== 'number' || !Number.isFinite(qty)) return { ok: false, reason: 'Enter a valid quantity.' };
      const a = this.account;
      const haveU = units(a.ald);
      const qU = units(qty);
      if (qU <= 0) return { ok: false, reason: 'Quantity must be greater than zero.' };
      if (qU > haveU) return { ok: false, reason: 'Quantity exceeds available ALD holdings.' };
      const dec = U.priceDecimals(this.price);
      const px = Math.round(this.price * Math.pow(10, dec)) / Math.pow(10, dec);
      if (!(px > 0)) return { ok: false, reason: 'Market price unavailable.' };
      const q = qU / ALD_UNITS;
      const grossC = Math.round(q * px * 100);
      if (grossC <= 0) return { ok: false, reason: 'Proceeds would be below $0.01.' };
      const feeC = 0;
      const netC = grossC - feeC;
      const costC = Math.round(q * a.avgCost * 100);
      const realizedC = netC - costC;
      // apply both balances together
      a.ald = (haveU - qU) / ALD_UNITS;
      a.usd = (cents(a.usd) + netC) / 100;
      a.realized = (cents(a.realized || 0) + realizedC) / 100;
      const rec = {
        id: 'SL-' + U.hex(4) + '-' + U.hex(4), type: 'SELL', asset: 'ALD', qty: q, price: px, priceDec: dec,
        gross: grossC / 100, fee: feeC / 100, net: netC / 100, realized: realizedC / 100,
        aldAfter: a.ald, usdAfter: a.usd, t: this.now(), status: 'Completed'
      };
      this.ledger.unshift(rec);
      if (this.ledger.length > LEDGER_MAX) this.ledger.length = LEDGER_MAX;
      this.emit('account', rec);
      this.emit('tick');
      return { ok: true, rec };
    }

    // Overwrite the account (settings "apply"); keeps the transaction ledger.
    setAccount(patch) {
      const a = this.account;
      if (U.isNum(patch.ald) && patch.ald >= 0) a.ald = units(patch.ald) / ALD_UNITS;
      if (U.isNum(patch.usd) && patch.usd >= 0) a.usd = cents(patch.usd) / 100;
      if (U.isNum(patch.avgCost) && patch.avgCost >= 0) a.avgCost = patch.avgCost;
      this.emit('account', null);
      this.emit('tick');
    }

    /* ---------------- derived figures ---------------- */
    // USD-weighted buy share of recent executions, exponentially decayed (τ = 30 s real time).
    pressure() {
      const now = performance.now();
      let b = 0, s = 0;
      for (let i = this.flow.length - 1; i >= 0; i--) {
        const f = this.flow[i];
        const age = (now - f.rt) / 1000;
        if (age > 180) break;
        const w = Math.exp(-age / 30) * f.value;
        if (f.side > 0) b += w; else s += w;
      }
      return b + s > 0 ? b / (b + s) : 0.5;
    }
    tradesPerMinute() {
      const now = performance.now();
      let n = 0;
      for (let i = this.flow.length - 1; i >= 0; i--) { if (now - this.flow[i].rt > 60000) break; n++; }
      return n;
    }
    flowStats() {
      const cls = SIZE_CLASSES.map(() => ({ bn: 0, bu: 0, sn: 0, su: 0 }));
      let bu = 0, su = 0, bn = 0, sn = 0;
      for (const f of this.flow) {
        const c = cls[f.cls];
        if (f.side > 0) { c.bn++; c.bu += f.value; bn++; bu += f.value; } else { c.sn++; c.su += f.value; sn++; su += f.value; }
      }
      return { cls, bu, su, bn, sn, count: this.flow.length };
    }

    stats() {
      const one = this.series['1m'];
      const now = this.simTime, from = now - DAY;
      let hi = this.price, lo = this.price, v = 0, q = 0, n = 0;
      for (let i = one.length - 1; i >= 0; i--) {
        const c = one[i];
        if (c.t + 6e4 <= from) break;
        if (c.h > hi) hi = c.h; if (c.l < lo) lo = c.l;
        v += c.v; q += c.q; n += c.n;
      }
      const p = this.price;
      const p24 = this._priceAt('1m', from);
      const p1h = this._priceAt('1m', now - 36e5);
      const p7d = this._priceAt('1H', now - 7 * DAY);
      let rv = 0;
      const m = Math.min(60, one.length - 1);
      if (m > 5) {
        let s1 = 0, s2 = 0;
        for (let i = one.length - m; i < one.length; i++) { const r = Math.log(one[i].c / one[i - 1].c); s1 += r; s2 += r * r; }
        const varr = Math.max(0, s2 / m - (s1 / m) * (s1 / m));
        rv = Math.sqrt(varr) * Math.sqrt(525600) * 100;
      }
      const supply = this.settings.supply;
      return {
        price: p, p24, p1h, p7d,
        chg24: (p / p24 - 1) * 100, chg24Abs: p - p24, chg1h: (p / p1h - 1) * 100, chg7d: (p / p7d - 1) * 100,
        high24: hi, low24: lo, vol24Ald: v, vol24: q, trades24: n, vwap: v > 0 ? q / v : p,
        mcap: p * supply, supply, rv1h: rv
      };
    }

    // Total = ALD × price + USD cash. USD cash never depends on the ALD price.
    portfolio(st) {
      const a = this.account, p = this.price;
      const aldVal = a.ald * p;
      const value = aldVal + a.usd;
      const cost = a.ald * a.avgCost;           // remaining cost basis
      const pnl = aldVal - cost;                // unrealized
      const ch24 = a.ald * (p - st.p24);        // only the ALD leg moves
      const prevVal = value - ch24;
      return {
        value, aldVal, cost, pnl, pnlPct: cost > 0 ? (pnl / cost) * 100 : 0, realized: a.realized || 0,
        ch24, ch24Pct: prevVal > 0 ? (ch24 / prevVal) * 100 : 0,
        allocAld: value > 0 ? (aldVal / value) * 100 : 0, allocUsd: value > 0 ? (a.usd / value) * 100 : 0
      };
    }

    /* ---------------- loops (independent; none advances the clock) ---------------- */
    start() {
      if (this.running) return;
      this.running = true;
      this.lastReal = performance.now();
      this._tick();
      this.tradeTimer = setTimeout(() => this._tradeLoop(), U.rand(600, 1800));
      this._bookLoop();
    }
    stop() {
      this.running = false;
      clearTimeout(this.tickTimer);
      clearTimeout(this.tradeTimer);
      clearTimeout(this.bookTimer);
    }
    _tick() {
      if (!this.running) return;
      const nowRt = performance.now();
      if (document.hidden) this.lastReal = nowRt; // dynamics pause while hidden; _sync() closes the gap on return
      else this.step(nowRt);
      const P = this._params();
      this.tickMs = U.rand(P.tick[0], P.tick[1]);
      this.tickTimer = setTimeout(() => this._tick(), this.tickMs);
    }
    _tradeLoop() {
      if (!this.running) return;
      if (!document.hidden) this._trade();
      this.tradeTimer = setTimeout(() => this._tradeLoop(), this._nextTradeDelay());
    }
    _bookLoop() {
      if (!this.running) return;
      const nowRt = performance.now();
      const dt = this._lastBook ? Math.min(2, (nowRt - this._lastBook) / 1000) : 1;
      this._lastBook = nowRt;
      if (!document.hidden) { this._updateBook(dt); this.emit('book'); }
      this.bookTimer = setTimeout(() => this._bookLoop(), U.rand(600, 1200));
    }
  }

  Object.assign(window.ALD, { Engine, TF, TF_KEYS, SIZE_CLASSES, PRICE_FLOOR, MODEL, SCENARIO });
})();
