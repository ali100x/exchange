/* ALD Markets — shared utilities: math, random sampling, formatting, fictional names.
   Everything here is deterministic-free helper code; no market state lives in this file. */
(function () {
  'use strict';

  const U = {};

  U.clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  U.rand = (a, b) => a + Math.random() * (b - a);
  U.randInt = (a, b) => Math.floor(a + Math.random() * (b - a + 1));
  U.isNum = (v) => typeof v === 'number' && Number.isFinite(v);

  // Standard normal (Marsaglia polar method, cached spare).
  let spare = null;
  U.gauss = function () {
    if (spare !== null) { const s = spare; spare = null; return s; }
    let u, v, s;
    do { u = Math.random() * 2 - 1; v = Math.random() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
    const m = Math.sqrt(-2 * Math.log(s) / s);
    spare = v * m;
    return u * m;
  };
  // Fat-tailed shock with unit variance (mixture of normals): mostly calm, occasionally sharp.
  U.fat = function () {
    const g = U.gauss();
    const r = Math.random();
    const x = r < 0.035 ? g * U.rand(2, 3.3) : r < 0.12 ? g * 1.45 : g;
    return x / 1.16;
  };
  U.lognorm = (mu, s) => Math.exp(mu + s * U.gauss());
  U.pick = (a) => a[Math.floor(Math.random() * a.length)];
  U.pickW = function (w) {
    let s = 0;
    for (let i = 0; i < w.length; i++) s += w[i];
    let r = Math.random() * s;
    for (let i = 0; i < w.length; i++) { r -= w[i]; if (r <= 0) return i; }
    return w.length - 1;
  };
  U.hex = function (n) {
    let s = '';
    for (let i = 0; i < n; i++) s += '0123456789ABCDEF'[Math.floor(Math.random() * 16)];
    return s;
  };

  U.niceStep = function (raw) {
    if (!(raw > 0) || !Number.isFinite(raw)) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const m = raw / p;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
  };
  U.stepDecimals = function (step) {
    let d = 0;
    while (d < 10) {
      const v = step * Math.pow(10, d);
      if (Math.abs(Math.round(v) - v) < 1e-6 * Math.max(1, v)) break;
      d++;
    }
    return d;
  };

  // Price precision adapts to magnitude: $2.4862, $24.862, $248.62, $0.24862 …
  U.priceDecimals = (p) => (p > 0 && Number.isFinite(p) ? U.clamp(4 - Math.floor(Math.log10(p)), 2, 8) : 4);

  const nfCache = new Map();
  U.nf = function (d) {
    let f = nfCache.get(d);
    if (!f) { f = new Intl.NumberFormat('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }); nfCache.set(d, f); }
    return f;
  };
  const isZero = (v, d) => Math.round(Math.abs(v) * Math.pow(10, d)) === 0;
  U.num = (v, d = 2) => U.nf(d).format(isZero(v, d) ? 0 : v);
  U.usd = (v, d = 2) => (v < 0 && !isZero(v, d) ? '-' : '') + '$' + U.num(Math.abs(v), d);
  U.susd = (v, d = 2) => (isZero(v, d) ? '' : v > 0 ? '+' : '-') + '$' + U.num(Math.abs(v), d);
  U.pct = (v, d = 2) => (isZero(v, d) ? '' : v > 0 ? '+' : '-') + U.num(Math.abs(v), d) + '%';
  U.sgn = (v, d = 4) => (isZero(v, d) ? '' : v > 0 ? '+' : '-') + U.num(Math.abs(v), d);
  U.price = (p) => U.num(p, U.priceDecimals(p));
  U.compact = function (v, d = 2) {
    const a = Math.abs(v);
    if (a >= 1e12) return U.num(v / 1e12, d) + 'T';
    if (a >= 1e9) return U.num(v / 1e9, d) + 'B';
    if (a >= 1e6) return U.num(v / 1e6, d) + 'M';
    if (a >= 1e4) return U.num(v / 1e3, d) + 'K';
    return U.num(v, a >= 100 ? 0 : d);
  };
  U.dirClass = (v, eps = 0) => (v > eps ? 'up' : v < -eps ? 'down' : 'flat');

  const pad = (n) => (n < 10 ? '0' : '') + n;
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  U.pad2 = pad;
  U.hms = (t) => { const d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };
  U.hm = (t) => { const d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
  U.dayMon = (t) => { const d = new Date(t); return d.getDate() + ' ' + MON[d.getMonth()]; };
  U.mon = (t) => { const d = new Date(t); return d.getMonth() === 0 ? MON[0] + " '" + String(d.getFullYear()).slice(2) : MON[d.getMonth()]; };
  U.dateLong = (t) => { const d = new Date(t); return DOW[d.getDay()] + ' ' + pad(d.getDate()) + ' ' + MON[d.getMonth()] + " '" + String(d.getFullYear()).slice(2); };
  U.dur = function (ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return h > 0 ? pad(h) + ':' + pad(m) + ':' + pad(x) : pad(m) + ':' + pad(x);
  };

  /* ---------- Fictional, anonymous trader handles ---------- */
  const PRE = ['Crypto', 'Silent', 'Atlas', 'Nexus', 'Moon', 'Delta', 'Quantum', 'Blue', 'Orion', 'Cipher', 'Alpha', 'Vault',
    'Midnight', 'Nova', 'Ledger', 'Titan', 'Block', 'Echo', 'Polar', 'Granite', 'Vector', 'Lunar', 'Solar', 'Kestrel',
    'Harbor', 'Cobalt', 'Onyx', 'Arc', 'Zenith', 'Meridian', 'Summit', 'Falcon', 'Raven', 'Copper', 'Crimson', 'Static',
    'Hollow', 'North', 'Slate', 'Drift', 'Signal', 'Prime', 'Sigma', 'Theta', 'Gamma', 'Rogue', 'Steady', 'Quiet',
    'Rapid', 'Deep', 'Cold', 'Grey', 'Night', 'Amber', 'Basalt', 'Cedar', 'Ember', 'Fjord', 'Helix', 'Ion', 'Jade',
    'Krypton', 'Lumen', 'Mosaic', 'Nimbus', 'Obsidian', 'Pulse', 'Quartz', 'Ridge', 'Sable', 'Tundra', 'Umbra', 'Vertex'];
  const SUF = ['Wolf', 'Whale', 'Trader', 'Capital', 'Hunter', 'Node', 'Fox', 'Ledger', 'Trade', 'X', 'Vector', 'Stack',
    'Ghost', 'Flow', 'Wave', 'Runner', 'Holder', 'Desk', 'Owl', 'Mint', 'Chain', 'Pilot', 'Scout', 'Shark', 'Hawk', 'Quant',
    'Byte', 'Hash', 'Pool', 'Signal', 'Grid', 'Edge', 'Lynx', 'Otter', 'Tiger', 'Viper', 'Sparrow', 'Tide', 'Peak',
    'Orbit', 'Forge', 'Bridge', 'Harbor', 'Keeper', 'Rider', 'Smith', 'Works', 'Line', 'Point', 'Bit'];
  const INST = ['Capital', 'Trading', 'Desk', 'Fund', 'Labs', 'Partners', 'Holdings', 'Markets', 'Research'];

  function freshName() {
    const f = Math.random();
    if (f < 0.27) return U.pick(PRE) + U.pick(SUF) + (Math.random() < 0.55 ? U.randInt(2, 99) : '');
    if (f < 0.40) return U.pick(PRE) + '_' + U.pick(SUF);
    if (f < 0.50) return '0x' + U.hex(4 + U.randInt(0, 2)).toLowerCase();
    if (f < 0.59) return U.pick(SUF) + '_' + pad(U.randInt(1, 99));
    if (f < 0.69) return U.pick(PRE).toLowerCase() + U.pick(SUF).toLowerCase() + U.randInt(1, 999);
    if (f < 0.76) return 'anon_' + U.hex(5).toLowerCase();
    if (f < 0.84) return U.pick(PRE) + U.pick(INST);
    if (f < 0.91) return U.pick(SUF) + U.pick(PRE) + U.randInt(1, 9);
    return U.pick(PRE) + U.pick(SUF) + '_' + U.randInt(10, 99);
  }

  const Names = {
    regulars: [],
    whales: [],
    init() {
      const seen = new Set();
      while (this.regulars.length < 160) { const n = freshName(); if (!seen.has(n)) { seen.add(n); this.regulars.push(n); } }
      while (this.whales.length < 14) {
        const n = Math.random() < 0.65 ? U.pick(PRE) + U.pick(['Capital', 'Fund', 'Holdings', 'Partners', 'Vault', 'Desk']) : '0x' + U.hex(6).toLowerCase();
        if (!seen.has(n)) { seen.add(n); this.whales.push(n); }
      }
    },
    // Sizeable traders recur often; retail flow is mostly new handles with some regulars.
    forClass(ci) {
      if (ci === 3 && Math.random() < 0.72) return this.whales[Math.floor(this.whales.length * Math.pow(Math.random(), 1.6))];
      const pReg = ci >= 2 ? 0.55 : 0.33;
      if (Math.random() < pReg) return this.regulars[Math.floor(this.regulars.length * Math.pow(Math.random(), 2.2))];
      return freshName();
    }
  };
  Names.init();

  window.ALD = window.ALD || {};
  window.ALD.U = U;
  window.ALD.Names = Names;
})();
