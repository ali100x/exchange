/* ALD Markets — application shell: settings, persistence, keyboard controller,
   data binding, live feeds, overlays. Presentation only; all market data comes from Engine. */
(function () {
  'use strict';
  const { U, Engine, PriceChart, AreaChart, DepthChart, drawSpark, TF, SIZE_CLASSES, SCENARIO } = window.ALD;

  /* ======================= settings ======================= */
  const KEY_SETTINGS = 'ald-markets.settings.v1';
  const KEY_SESSION = 'ald-markets.session.v3';
  const KEY_BACKUP = 'ald-markets.backup.';   // + what + '.' + timestamp — data saved under an earlier scenario
  // Demonstration scenario (history from 3 Nov 2026): 100,000 ALD bought at $0.50 ($50,000),
  // now $0.80 ($80,000). Supply 1,750,000 ALD → market cap $1.4M at $0.80. All derived, not fixed.
  const DEFAULTS = {
    scenario: SCENARIO.id,
    startPrice: 0.80, startHoldings: 100000, startUsd: 0, avgCost: 0.50, supply: 1750000,
    neutralVol: 1, bullIntensity: 1, tankIntensity: 1, tradeFreq: 1,
    chartType: 'candle', defaultTf: '1m', hideBalance: false, showScenario: false,
    persist: true, resumeScenario: false,
    ui: { ema20: true, ema50: false, vol: true, tab: 'holdings', view: 'trade', perfRange: '24H', pvRange: '24H' }
  };
  const LIMITS = {
    startPrice: [0.0001, 100000], startHoldings: [0, 1e9], startUsd: [0, 1e10], avgCost: [0, 100000], supply: [1, 1e12],
    neutralVol: [0.25, 2.5], bullIntensity: [0.25, 3], tankIntensity: [0.25, 3], tradeFreq: [0.25, 3]
  };

  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* storage unavailable */ } }
  };

  let scenarioChanged = false;
  function loadSettings() {
    const s = JSON.parse(JSON.stringify(DEFAULTS));
    let o = null;
    try { o = JSON.parse(store.get(KEY_SETTINGS) || 'null'); } catch (e) { o = null; }
    if (!o || typeof o !== 'object') return s;
    // Settings saved under an earlier scenario: keep a copy, and take the new scenario's starting
    // account and market values instead of the old ones. Display and behaviour preferences carry over.
    const sameScenario = o.scenario === SCENARIO.id;
    if (!sameScenario) { store.set(KEY_BACKUP + 'settings.' + Date.now(), store.get(KEY_SETTINGS)); scenarioChanged = true; }
    const SCENARIO_KEYS = ['startPrice', 'startHoldings', 'startUsd', 'avgCost', 'supply'];
    for (const k of Object.keys(LIMITS)) if (U.isNum(o[k]) && (sameScenario || !SCENARIO_KEYS.includes(k))) s[k] = U.clamp(o[k], LIMITS[k][0], LIMITS[k][1]);
    if (o.chartType === 'candle' || o.chartType === 'line') s.chartType = o.chartType;
    if (TF[o.defaultTf]) s.defaultTf = o.defaultTf;
    for (const k of ['hideBalance', 'showScenario', 'persist', 'resumeScenario']) if (typeof o[k] === 'boolean') s[k] = o[k];
    if (o.ui && typeof o.ui === 'object') {
      for (const k of ['ema20', 'ema50', 'vol']) if (typeof o.ui[k] === 'boolean') s.ui[k] = o.ui[k];
      if (['holdings', 'ledger', 'trades', 'stats', 'flow', 'perf'].includes(o.ui.tab)) s.ui.tab = o.ui.tab;
      if (['trade', 'portfolio', 'markets'].includes(o.ui.view)) s.ui.view = o.ui.view;
      for (const k of ['perfRange', 'pvRange']) if (['1H', '24H', '7D', '30D'].includes(o.ui[k])) s.ui[k] = o.ui[k];
    }
    return s;
  }
  const settings = loadSettings();
  const saveSettings = () => store.set(KEY_SETTINGS, JSON.stringify(settings));
  if (scenarioChanged) saveSettings();

  /* ======================= engine ======================= */
  if (window.__ALD_ENGINE) window.__ALD_ENGINE.stop(); // guarantee a single running engine
  const eng = new Engine(settings);
  window.__ALD_ENGINE = eng;
  let restored = false, backedUp = false;
  if (settings.persist) {
    const raw = store.get(KEY_SESSION);
    let d = null;
    try { d = JSON.parse(raw || 'null'); } catch (e) { d = null; }
    // A session saved under an earlier scenario is kept aside (not restored, not overwritten).
    if (d && d.scenario !== SCENARIO.id) {
      backedUp = store.set(KEY_BACKUP + 'session.' + (U.isNum(d.savedAt) ? d.savedAt : Date.now()), raw);
      store.del(KEY_SESSION);
      d = null;
    }
    // Same scenario, earlier version of the synthetic history: keep a copy of the save as it was,
    // then restore it with the current history under the unchanged live session.
    if (d && d.history !== SCENARIO.history) store.set(KEY_BACKUP + 'session.' + (U.isNum(d.savedAt) ? d.savedAt : Date.now()), raw);
    if (d) restored = eng.restore(d);
    if (d && !restored) store.del(KEY_SESSION);
    if (restored && eng.historyRebased) store.set(KEY_SESSION, JSON.stringify(eng.serialize()));
  }
  if (!restored) eng.initFresh();

  /* ======================= persistence ======================= */
  let lastSaved = null;
  function saveSession() {
    if (!settings.persist) return;
    if (store.set(KEY_SESSION, JSON.stringify(eng.serialize()))) lastSaved = Date.now();
  }
  setInterval(saveSession, 5000);
  window.addEventListener('pagehide', saveSession);
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveSession(); });

  /* ======================= binding ======================= */
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  let privacy = settings.hideBalance;
  const bound = new Map();
  for (const el of $$('[data-k]')) {
    const k = el.dataset.k;
    if (!bound.has(k)) bound.set(k, []);
    bound.get(k).push(el);
  }
  function set(k, text, cls) {
    const arr = bound.get(k);
    if (!arr) return;
    for (const el of arr) {
      const priv = privacy && el.hasAttribute('data-private');
      const t = priv ? (el.dataset.mask != null ? el.dataset.mask : '••••••') : text;
      if (el._t !== t) { el.textContent = t; el._t = t; }
      const c = priv ? 'masked' : cls || '';
      if (el._c !== c) {
        if (el._c) el.classList.remove(...el._c.split(' '));
        if (c) el.classList.add(...c.split(' '));
        el._c = c;
      }
    }
  }
  // Rolling digit treatment: changed characters flash green/red and settle to white.
  const tickers = $$('[data-ticker]');
  function setTicker(el, text, dir) {
    if (privacy) {
      if (el._t !== 'MASK') { el.textContent = '$•••,•••.••'; el._t = 'MASK'; el.classList.add('masked'); }
      return;
    }
    if (el._t === text) return;
    el.classList.remove('masked');
    const old = el._t && el._t !== 'MASK' ? el._t : null;
    let html = '';
    const cls = dir > 0 ? 'u' : dir < 0 ? 'n' : '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const changed = old && old.length === text.length && old[i] !== ch && cls;
      html += changed ? '<span class="d ' + cls + '">' + ch + '</span>' : '<span class="d">' + ch + '</span>';
    }
    el.innerHTML = html;
    el._t = text;
  }

  /* ======================= order book DOM ======================= */
  const N_LV = 20;
  const asksEl = $('#ob-asks'), bidsEl = $('#ob-bids');
  const mkRows = (host) => {
    const rows = [];
    for (let i = 0; i < N_LV; i++) {
      const r = document.createElement('div');
      r.className = 'obr';
      r.innerHTML = '<i class="bar"></i><span class="obr-p"></span><span class="obr-q"></span><span class="obr-c"></span>';
      host.appendChild(r);
      rows.push({ bar: r.children[0], p: r.children[1], q: r.children[2], c: r.children[3], k: '' });
    }
    return rows;
  };
  const askRows = mkRows(asksEl).reverse(); // askRows[0] is the row closest to the spread (bottom)
  const bidRows = mkRows(bidsEl);
  function renderBook() {
    const b = eng.book;
    if (!b) return;
    const maxCum = Math.max(b.bidTotal, b.askTotal);
    const fill = (rows, levels) => {
      for (let i = 0; i < N_LV; i++) {
        const l = levels[i], r = rows[i];
        const pt = U.num(l.p, b.dec), qt = U.num(l.q, 2), ct = U.compact(l.cum, 2);
        if (r.p.textContent !== pt) r.p.textContent = pt;
        if (r.q.textContent !== qt) r.q.textContent = qt;
        if (r.c.textContent !== ct) r.c.textContent = ct;
        r.bar.style.width = ((l.cum / maxCum) * 100).toFixed(1) + '%';
      }
    };
    fill(askRows, b.asks);
    fill(bidRows, b.bids);
    const share = (b.bidTotal / (b.bidTotal + b.askTotal)) * 100;
    $('#ratio-bid').style.width = share.toFixed(1) + '%';
    set('bidShare', share.toFixed(0) + '%');
    set('askShare', (100 - share).toFixed(0) + '%');
    set('spread', U.num(b.spread, b.dec));
    set('spreadPct', '(' + U.num((b.spread / b.mid) * 100, 3) + '%)');
    set('mid', U.num(b.mid, b.dec + 1));
    set('bidDepth', U.compact(b.bidTotal) + ' ALD · ' + '$' + U.compact(b.bidTotal * b.mid));
    set('askDepth', U.compact(b.askTotal) + ' ALD · ' + '$' + U.compact(b.askTotal * b.mid));
  }
  eng.on('book', renderBook); // the book has its own refresh loop in the engine

  /* ======================= real-time helpers ======================= */
  // Relative age of a real timestamp: "Just now", "1 second ago", "12 seconds ago", "1 minute ago"…
  function ago(t, now) {
    const s = Math.max(0, Math.floor((now - t) / 1000));
    if (s < 1) return 'Just now';
    if (s < 60) return s === 1 ? '1 second ago' : s + ' seconds ago';
    const m = Math.floor(s / 60);
    if (m < 60) return m === 1 ? '1 minute ago' : m + ' minutes ago';
    const h = Math.floor(m / 60);
    if (h < 24) return h === 1 ? '1 hour ago' : h + ' hours ago';
    const d = Math.floor(h / 24);
    return d === 1 ? '1 day ago' : d + ' days ago';
  }
  const stamp = (t) => { const d = new Date(t); return U.dayMon(t) + ' ' + d.getFullYear() + ' · ' + U.hms(t); };
  // ALD quantities: 2 decimals, more (up to the 6-decimal accounting precision) only when needed.
  function fmtAld(q) {
    let d = 2;
    while (d < 6 && Math.abs(Math.round(q * Math.pow(10, d)) - q * Math.pow(10, d)) > 1e-6) d++;
    return U.num(q, d);
  }

  /* ======================= trade feeds ======================= */
  const feedEl = $('#feed'), histEl = $('#hist-body');
  const CLS_TAG = ['', '', '<span class="tag tag-large">LARGE</span>', '<span class="tag tag-whale">WHALE</span>'];
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function feedRow(tr, animate) {
    const d = document.createElement('div');
    d.className = 'trow ' + (tr.side > 0 ? 'buy' : 'sell') + (animate ? ' enter' : '');
    const dp = U.priceDecimals(tr.price);
    d.innerHTML =
      '<span class="tside">' + (tr.side > 0 ? 'BUY' : 'SELL') + '</span>' +
      '<span class="user">' + esc(tr.user) + CLS_TAG[tr.cls] + '</span>' +
      '<span class="val">' + U.usd(tr.value) + '</span>' +
      '<span class="l2">' + U.num(tr.qty, 2) + ' ALD <span class="at">@</span> ' + U.num(tr.price, dp) + '</span>' +
      '<span class="time">' + ago(tr.t, Date.now()) + '</span>';
    d.title = (tr.side > 0 ? 'Bought ' : 'Sold ') + U.num(tr.qty, 2) + ' ALD at $' + U.num(tr.price, dp) + ' · ' + U.hms(tr.t) + ' — simulated execution ' + tr.id;
    d._t = tr.t;
    d._time = d.lastChild;
    return d;
  }
  function histRow(tr, fresh) {
    const r = document.createElement('tr');
    if (fresh) r.className = 'fresh';
    const sc = tr.side > 0 ? 'up' : 'down';
    r.innerHTML =
      '<td>' + U.hms(tr.t) + '</td><td>' + tr.id + '</td><td>' + esc(tr.user) + '</td>' +
      '<td class="' + sc + '">' + (tr.side > 0 ? 'Buy' : 'Sell') + '</td><td>' + SIZE_CLASSES[tr.cls].label + '</td>' +
      '<td>' + U.num(tr.qty, 2) + '</td><td class="' + sc + '">' + U.num(tr.price, U.priceDecimals(tr.price)) + '</td><td>' + U.usd(tr.value) + '</td>';
    return r;
  }
  function rebuildFeeds() {
    feedEl.textContent = '';
    histEl.textContent = '';
    const fragA = document.createDocumentFragment(), fragB = document.createDocumentFragment();
    for (const tr of eng.trades.slice(0, 40)) fragA.appendChild(feedRow(tr, false));
    for (const tr of eng.trades) fragB.appendChild(histRow(tr, false));
    feedEl.appendChild(fragA);
    histEl.appendChild(fragB);
  }
  function refreshAges(now) {
    for (const r of feedEl.children) {
      const t = ago(r._t, now);
      if (r._time && r._time.textContent !== t) r._time.textContent = t;
    }
  }
  eng.on('trade', (tr) => {
    feedEl.insertBefore(feedRow(tr, true), feedEl.firstChild);
    while (feedEl.children.length > 40) feedEl.lastChild.remove();
    histEl.insertBefore(histRow(tr, true), histEl.firstChild);
    while (histEl.children.length > 60) histEl.lastChild.remove();
    scheduleUI();
  });

  /* ======================= main UI update ======================= */
  let lastPrice = eng.price, priceDir = 0, lastTitle = 0, lastPfVal = null;
  let uiQueued = false;
  function scheduleUI() { if (!uiQueued) { uiQueued = true; requestAnimationFrame(updateUI); } }
  eng.on('tick', scheduleUI);

  function updateUI() {
    uiQueued = false;
    const st = eng.stats(), pf = eng.portfolio(st), a = eng.account, p = st.price;
    if (p > lastPrice) priceDir = 1; else if (p < lastPrice) priceDir = -1;
    lastPrice = p;
    const pc = priceDir > 0 ? 'up' : priceDir < 0 ? 'down' : '';
    const ps = U.price(p);

    set('priceHdr', '$' + ps, pc);
    set('price', '$' + ps);
    set('obLast', ps, pc);
    set('chg24', U.pct(st.chg24), 'chg ' + U.dirClass(st.chg24, 0.005));
    set('chg24Abs', U.sgn(st.chg24Abs, U.priceDecimals(p)), U.dirClass(st.chg24));
    set('chg1h', U.pct(st.chg1h), U.dirClass(st.chg1h, 0.005));
    set('chg7d', U.pct(st.chg7d), U.dirClass(st.chg7d, 0.005));
    set('high24', '$' + U.price(st.high24));
    set('low24', '$' + U.price(st.low24));
    const rp = st.high24 > st.low24 ? ((p - st.low24) / (st.high24 - st.low24)) * 100 : 50;
    set('rangePos', U.num(rp, 1) + '%');
    $('#range-mark').style.left = 'calc(' + U.clamp(rp, 0, 100).toFixed(1) + '% - 1px)';
    set('vwap', '$' + U.price(st.vwap));
    set('vol24', U.usd(st.vol24));
    set('vol24c', '$' + U.compact(st.vol24));
    set('vol24Ald', U.num(st.vol24Ald, 2) + ' ALD');
    set('vol24AldC', U.compact(st.vol24Ald) + ' ALD');
    set('trades24', U.num(st.trades24, 0));
    set('mcap', U.usd(st.mcap, 0));
    set('mcapC', '$' + U.compact(st.mcap));
    set('supply', U.num(st.supply, 0) + ' ALD');
    set('supplyC', U.compact(st.supply) + ' ALD');
    set('rv1h', U.num(st.rv1h, 1) + '%');

    // account (all derived: value = ALD × price + USD)
    const pfStr = U.usd(pf.value);
    const pfDir = lastPfVal == null ? 0 : pf.value > lastPfVal ? 1 : pf.value < lastPfVal ? -1 : 0;
    lastPfVal = pf.value;
    for (const el of tickers) setTicker(el, pfStr, pfDir);
    set('pfValue', pfStr);
    set('pnl', U.susd(pf.pnl), U.dirClass(pf.pnl, 0.005));
    set('pnlPctP', '(' + U.pct(pf.pnlPct) + ')', U.dirClass(pf.pnl, 0.005));
    set('pf24', U.susd(pf.ch24) + ' (' + U.pct(pf.ch24Pct) + ')', U.dirClass(pf.ch24, 0.005));
    set('pf24Pct', U.pct(pf.ch24Pct), U.dirClass(pf.ch24, 0.005));
    set('aldU', fmtAld(a.ald) + ' ALD');
    set('ald', fmtAld(a.ald));
    set('sellAvail', fmtAld(a.ald) + ' ALD');
    set('usd', U.usd(a.usd));
    set('usdN', U.num(a.usd, 2));
    set('aldVal', U.usd(pf.aldVal));
    set('realized', U.susd(pf.realized) || '$0.00', U.dirClass(pf.realized, 0.005));
    set('avgCost', a.ald > 0 ? '$' + U.price(a.avgCost) : '—');
    set('costBasis', U.usd(pf.cost));
    const canSell = a.ald > 0;
    for (const b of sellBtns) if (b.disabled === canSell) { b.disabled = !canSell; b.title = canSell ? 'Convert AldoCoin into simulated USD cash' : 'No ALD available to sell'; }
    if (openId === 'sell') renderSell();
    set('breakEven', a.avgCost > 0 && a.ald > 0 ? U.pct((a.avgCost / p - 1) * 100) : '—', a.avgCost > 0 && a.ald > 0 ? U.dirClass(-(a.avgCost / p - 1)) : '');
    set('allocAld', U.num(pf.allocAld, 2) + '%');
    set('allocUsd', U.num(pf.allocUsd, 2) + '%');
    for (const el of $$('[data-alloc]')) el.style.width = (privacy ? 0 : el.dataset.alloc === 'ald' ? pf.allocAld : pf.allocUsd).toFixed(2) + '%';
    set('acctId', eng.accountId.replace(/^ALD-([0-9A-F]{4})-/, 'ALD-••••-'));

    // order flow
    const pr = eng.pressure() * 100;
    set('buyPct', U.num(pr, 1) + '%');
    set('sellPct', U.num(100 - pr, 1) + '%');
    for (const el of $$('[data-press]')) el.style.width = pr.toFixed(1) + '%';
    const tpm = eng.tradesPerMinute();
    const lvl = tpm < 12 ? 1 : tpm < 32 ? 2 : tpm < 45 ? 3 : 4; // real executions in the last 60 s
    set('activity', ['', 'Low', 'Normal', 'Elevated', 'High'][lvl]);
    $('#act-bars').dataset.act = lvl;
    set('tpm', tpm + '/min');
    set('tpm2', String(tpm));

    // meta (the clock itself has its own once-per-second loop below)
    set('tfNote', '1 candle = ' + chart.tf + ' · real time');
    set('tickMs', Math.round(eng.tickMs) + ' ms');
    set('saved', settings.persist ? (lastSaved ? 'Session saved ' + U.hms(lastSaved) : 'Session saving…') : 'Session persistence off');

    const fs = eng.flowStats();
    set('flowBu', U.usd(fs.bu));
    set('flowSu', U.usd(fs.su));
    set('flowNet', U.susd(fs.bu - fs.su), U.dirClass(fs.bu - fs.su));
    set('avgTrade', fs.count ? U.usd((fs.bu + fs.su) / fs.count) : '—');
    if (activeTab === 'flow' && activeView === 'trade') renderFlow(fs);

    // secondary charts only redraw when visible
    if (activeView === 'trade' && activeTab === 'perf') perfChart.draw();
    if (activeView === 'portfolio') pvChart.draw();
    if (activeView === 'markets') {
      depthChart.draw();
      const s15 = eng.series['15m'];
      drawSpark($('#cv-spark'), s15.slice(-96).map((c) => c.c));
    }
    const now = performance.now();
    if (now - lastTitle > 1000) { lastTitle = now; document.title = '$' + ps + ' ALD/USD · ALD Markets (Simulated)'; }
  }

  function renderFlow(fs) {
    const body = $('#flow-body');
    let html = '';
    fs.cls.forEach((c, i) => {
      const C = SIZE_CLASSES[i], tot = c.bu + c.su;
      html += '<tr><td>' + C.label + '</td><td>' + U.num(C.lo, 0) + ' – ' + U.num(C.hi, 0) + '</td><td>' + c.bn + '</td><td class="up">' + U.usd(c.bu) +
        '</td><td>' + c.sn + '</td><td class="down">' + U.usd(c.su) + '</td><td>' + (tot > 0 ? U.num((c.bu / tot) * 100, 1) + '%' : '—') + '</td></tr>';
    });
    if (body._h !== html) { body.innerHTML = html; body._h = html; }
  }

  /* ======================= charts ======================= */
  const liveBtn = $('#btn-live');
  const chart = new PriceChart($('#cv-main'), eng, { onFollow: (f) => { liveBtn.hidden = f; } });
  chart.setType(settings.chartType);
  chart.tf = settings.defaultTf;
  chart.ema20 = settings.ui.ema20; chart.ema50 = settings.ui.ema50; chart.showVol = settings.ui.vol;

  const RANGES = { '1H': ['1m', 61], '24H': ['15m', 97], '7D': ['1H', 169], '30D': ['4H', 181] };
  const perfPoints = (range) => () => {
    const [tf, n] = RANGES[range()];
    const arr = eng.series[tf], a = eng.account;
    const pts = arr.slice(-n).map((c) => ({ t: c.t, v: c.c * a.ald + a.usd }));
    if (pts.length) pts[pts.length - 1] = { t: eng.now(), v: eng.price * a.ald + a.usd };
    return pts;
  };
  const perfChart = new AreaChart($('#cv-perf'), { points: perfPoints(() => settings.ui.perfRange), masked: () => privacy });
  const pvChart = new AreaChart($('#cv-pv'), { points: perfPoints(() => settings.ui.pvRange), masked: () => privacy });
  const depthChart = new DepthChart($('#cv-depth'), eng);

  function syncToolbar() {
    for (const b of $$('#tf-seg button')) b.classList.toggle('is-active', b.dataset.tf === chart.tf);
    for (const b of $$('#type-seg button')) b.classList.toggle('is-active', b.dataset.type === chart.type);
    for (const b of $$('.tog')) {
      const on = b.dataset.ind === 'ema20' ? chart.ema20 : b.dataset.ind === 'ema50' ? chart.ema50 : chart.showVol;
      b.setAttribute('aria-pressed', String(on));
    }
    for (const g of $$('[data-range-group]')) {
      const cur = g.dataset.rangeGroup === 'perf' ? settings.ui.perfRange : settings.ui.pvRange;
      for (const b of g.children) b.classList.toggle('is-active', b.dataset.range === cur);
    }
  }
  $('#tf-seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { chart.setTf(b.dataset.tf); syncToolbar(); scheduleUI(); } });
  $('#type-seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { chart.setType(b.dataset.type); syncToolbar(); } });
  for (const b of $$('.tog')) b.addEventListener('click', () => {
    const k = b.dataset.ind;
    if (k === 'ema20') chart.ema20 = settings.ui.ema20 = !chart.ema20;
    else if (k === 'ema50') chart.ema50 = settings.ui.ema50 = !chart.ema50;
    else chart.showVol = settings.ui.vol = !chart.showVol;
    chart.dirty = true; syncToolbar(); saveSettings();
  });
  for (const g of $$('[data-range-group]')) g.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (g.dataset.rangeGroup === 'perf') { settings.ui.perfRange = b.dataset.range; perfChart.draw(); }
    else { settings.ui.pvRange = b.dataset.range; pvChart.draw(); }
    syncToolbar(); saveSettings();
  });
  $('#btn-reset-view').addEventListener('click', () => chart.resetView(false));
  liveBtn.addEventListener('click', () => chart.goLive());

  /* ======================= views & tabs ======================= */
  let activeView = 'trade', activeTab = 'holdings';
  function setView(v) {
    activeView = v; settings.ui.view = v;
    for (const b of $$('.nav-tab')) { const on = b.dataset.view === v; b.classList.toggle('is-active', on); b.setAttribute('aria-selected', String(on)); }
    for (const s of $$('.view')) s.classList.toggle('is-active', s.dataset.view === v);
    chart.dirty = true;
    saveSettings();
    requestAnimationFrame(updateUI);
  }
  function setTab(t) {
    activeTab = t; settings.ui.tab = t;
    for (const b of $$('.tab')) { const on = b.dataset.tab === t; b.classList.toggle('is-active', on); b.setAttribute('aria-selected', String(on)); }
    for (const p of $$('.pane')) p.classList.toggle('is-active', p.dataset.pane === t);
    saveSettings();
    requestAnimationFrame(updateUI);
  }
  for (const b of $$('.nav-tab')) b.addEventListener('click', () => setView(b.dataset.view));
  for (const b of $$('.tab')) b.addEventListener('click', () => setTab(b.dataset.tab));
  for (const b of $$('[data-goto]')) b.addEventListener('click', () => setView(b.dataset.goto));

  /* ======================= privacy ======================= */
  function setPrivacy(on) {
    privacy = on;
    settings.hideBalance = on;
    saveSettings();
    for (const b of $$('[data-eye]')) {
      b.setAttribute('aria-pressed', String(on));
      b.setAttribute('aria-label', on ? 'Show balances' : 'Hide balances');
      b.title = on ? 'Show balances' : 'Hide balances';
      b.querySelector('use').setAttribute('href', on ? '#i-eye-off' : '#i-eye');
    }
    $('#pop-privacy').textContent = on ? 'Show balances' : 'Hide balances';
    for (const el of tickers) el._t = null;
    const hb = $('#set-hideBalance'); if (hb) hb.checked = on;
    $('#sell-hidden').hidden = !on;
    renderLedger();
    updateUI();
    perfChart.draw(); pvChart.draw();
  }
  for (const b of $$('[data-eye]')) b.addEventListener('click', () => setPrivacy(!privacy));
  $('#pop-privacy').addEventListener('click', () => setPrivacy(!privacy));

  /* ======================= overlays ======================= */
  const scrim = $('#scrim'), pop = $('#acct-pop'), acctBtn = $('#btn-account');
  let openId = null, returnFocus = null;
  function openOverlay(id) {
    closePopover();
    closeOverlay();
    const el = document.getElementById(id);
    returnFocus = document.activeElement;
    el.hidden = false; scrim.hidden = false; openId = id;
    if (id === 'help') syncHelp();
    const f = el.querySelector('[data-autofocus]') || el.querySelector('[data-close], button, input, select');
    if (f) f.focus();
  }
  function closeOverlay() {
    if (!openId) return;
    document.getElementById(openId).hidden = true;
    scrim.hidden = true; openId = null;
    if (returnFocus && returnFocus.focus) returnFocus.focus();
  }
  function closePopover() { pop.hidden = true; acctBtn.setAttribute('aria-expanded', 'false'); }
  scrim.addEventListener('click', closeOverlay);
  for (const b of $$('[data-close]')) b.addEventListener('click', closeOverlay);
  $('#btn-help').addEventListener('click', () => openOverlay('help'));
  $('#btn-settings').addEventListener('click', () => openOverlay('settings'));
  acctBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = pop.hidden;
    pop.hidden = !open; acctBtn.setAttribute('aria-expanded', String(open));
  });
  for (const b of $$('[data-open]')) b.addEventListener('click', () => openOverlay(b.dataset.open));
  document.addEventListener('click', (e) => { if (!pop.hidden && !pop.contains(e.target) && e.target !== acctBtn) closePopover(); });
  // keep keyboard focus inside an open dialog
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || !openId) return;
    const f = $$('button, input, select, [tabindex]:not([tabindex="-1"])', document.getElementById(openId)).filter((x) => !x.disabled && x.offsetParent !== null);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });

  function toast(msg, lines, ms) {
    const t = document.createElement('div');
    t.className = 'toast';
    if (lines) {
      const b = document.createElement('b'); b.textContent = msg; t.appendChild(b);
      for (const l of lines) { const d = document.createElement('div'); d.className = 'tl'; d.textContent = l; t.appendChild(d); }
    } else t.textContent = msg;
    t.setAttribute('role', 'status');
    $('#toasts').appendChild(t);
    setTimeout(() => t.remove(), ms || 4200);
  }

  /* ======================= scenario indicators ======================= */
  const MODE_LABEL = { NEUTRAL: 'Neutral Market', BULL: 'Bull Market', TANK: 'Tank Market' };
  function syncHelp() {
    for (const d of $$('#scen > div')) d.classList.toggle('is-active', d.dataset.mode === eng.mode);
    const chip = $('#scenario-chip');
    chip.hidden = !settings.showScenario;
    chip.textContent = 'Scenario: ' + MODE_LABEL[eng.mode];
  }
  eng.on('mode', () => { syncHelp(); if (settings.resumeScenario) saveSession(); });

  /* ======================= keyboard controller ======================= */
  // Direct state selection — no toggles. Up = Bull, Down = Tank, Right = Neutral. Left is unassigned.
  const ARROW_MODE = { ArrowUp: 'BULL', ArrowDown: 'TANK', ArrowRight: 'NEUTRAL' };
  const held = new Set();
  // Any focused form control (text, number, slider, select, checkbox…) keeps its native arrow behaviour.
  const inControl = (t) => !!(t && t.closest && (t.isContentEditable || t.closest('input, textarea, select, [contenteditable], [role="slider"], [role="listbox"], [role="menu"]')));
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closePopover(); closeOverlay(); return; }
    const mode = ARROW_MODE[e.code] || ARROW_MODE[e.key];
    if (!mode) return;                                         // includes ArrowLeft: left to the browser
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    if (openId || inControl(e.target)) return;                 // dialogs, settings, help, fields, sliders
    e.preventDefault();                                        // handled: never scroll the page
    const id = e.code || e.key;
    if (e.repeat || held.has(id)) return;                      // one physical press = one command
    held.add(id);
    eng.setMode(mode);                                         // same state → no-op inside the engine
  }, true);
  window.addEventListener('keyup', (e) => { held.delete(e.code || e.key); }, true);
  window.addEventListener('blur', () => held.clear());
  document.addEventListener('visibilitychange', () => held.clear());

  /* ======================= real-time clock ======================= */
  // Its own loop, aligned to wall-clock second boundaries, reading Date.now() every time — so it can
  // never drift or skip, and after a hidden tab it simply shows the current time.
  let clockTimer = 0;
  function clockTick() {
    clearTimeout(clockTimer);
    const now = Date.now();
    set('clock', U.hms(now));
    set('clockDate', U.dayMon(now));
    refreshAges(now);
    clockTimer = setTimeout(clockTick, 1000 - (now % 1000) + 4);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) clockTick(); });
  eng.on('resync', () => { refreshAges(Date.now()); scheduleUI(); });

  /* ======================= my transactions (personal ledger) ======================= */
  const ledgerBodies = $$('tbody[data-ledger]');
  function renderLedger(freshId) {
    const L = eng.ledger;
    let html = '';
    if (!L.length) {
      html = '<tr><td class="empty" colspan="11">No transactions yet. Sales of ALD from your simulated account appear here, with the values they executed at.</td></tr>';
    } else {
      const m = (s, mask) => (privacy ? '<span class="masked">' + (mask || '••••••') + '</span>' : s);
      for (const x of L) {
        html += '<tr' + (x.id === freshId ? ' class="fresh"' : '') + '><td>' + stamp(x.t) + '</td><td>' + esc(x.id) + '</td>' +
          '<td class="down">Sell</td><td>ALD → USD</td>' +
          '<td>' + m(fmtAld(x.qty)) + '</td><td>$' + U.num(x.price, U.isNum(x.priceDec) ? x.priceDec : U.priceDecimals(x.price)) + '</td>' +
          '<td>' + m(U.usd(x.gross), '$••••••') + '</td><td>' + U.usd(x.fee) + '</td><td>' + m(U.usd(x.net), '$••••••') + '</td>' +
          '<td class="' + (privacy ? '' : U.dirClass(x.realized, 0.005)) + '">' + m(U.susd(x.realized), '$••••••') + '</td>' +
          '<td><span class="st">' + esc(x.status || 'Completed') + '</span></td></tr>';
      }
    }
    for (const b of ledgerBodies) b.innerHTML = html;
  }

  /* ======================= sell ALD ======================= */
  const UNITS = 1e6, sellBtns = $$('[data-sell]');
  const sq = $('#sell-qty'), sRange = $('#sell-range'), sOut = $('#sell-pct-out'), sErr = $('#sell-err'), sConfirm = $('#sell-confirm');
  const sBox = sq.parentElement, presets = $$('.sell-presets button');
  let sellQ = null, sellErr = '', sellBusy = false; // sellQ: quantity in integer ALD units (1e-6)
  const availU = () => Math.round(eng.account.ald * UNITS);
  const qtyText = (u) => { const s = (u / UNITS).toFixed(6).replace(/\.?0+$/, ''); return s; };
  const execPrice = () => { const d = U.priceDecimals(eng.price), f = Math.pow(10, d); return Math.round(eng.price * f) / f; };

  function setPct(p, fromSlider) {
    const av = availU();
    p = U.clamp(p, 0, 100);
    sellQ = p >= 100 ? av : Math.floor((av * p) / 100);
    sq.value = sellQ > 0 ? qtyText(sellQ) : '';
    if (!fromSlider) sRange.value = p;
    sellErr = sellQ > 0 || p === 0 ? '' : 'Quantity must be greater than zero.';
    if (p === 0) sellQ = null;
    renderSell(p);
  }
  function fromInput() {
    const raw = sq.value.replace(/[\s,]/g, '');
    const av = availU();
    sellErr = ''; sellQ = null;
    if (raw === '') { sRange.value = 0; return renderSell(0); }
    if (!/^(\d+\.?\d*|\.\d+)$/.test(raw)) sellErr = 'Enter a positive number, e.g. 2500 or 2500.5.';
    else if ((raw.split('.')[1] || '').length > 6) sellErr = 'Use at most 6 decimal places.';
    else {
      const v = parseFloat(raw);
      if (!U.isNum(v)) sellErr = 'Enter a valid number.';
      else {
        const u = Math.round(v * UNITS);
        if (u <= 0) sellErr = 'Quantity must be greater than zero.';
        else if (u > av) { sellErr = 'Exceeds your available ' + (privacy ? '' : fmtAld(av / UNITS) + ' ') + 'ALD.'; sellQ = u; }
        else sellQ = u;
      }
    }
    const p = sellQ != null && av > 0 ? Math.min(100, (sellQ / av) * 100) : 0;
    sRange.value = p;
    renderSell(p);
  }
  function renderSell(pct) {
    const a = eng.account, av = availU();
    if (pct == null) pct = +sRange.value;
    sOut.textContent = U.num(pct, 1) + '%';
    for (const b of presets) { b.classList.toggle('is-active', Math.abs(+b.dataset.pct - pct) < 1e-9 && sellQ != null); b.disabled = av <= 0 || sellBusy; }
    sRange.disabled = av <= 0 || sellBusy;
    const valid = sellQ != null && sellQ > 0 && sellQ <= av && !sellErr;
    const px = execPrice();
    const q = valid ? sellQ / UNITS : 0;
    const grossC = valid ? Math.round(q * px * 100) : 0;
    let err = sellErr;
    if (valid && grossC <= 0) err = 'Proceeds would be below $0.01.';
    if (av <= 0 && !err) err = 'No ALD available to sell.';
    if (sErr.textContent !== err) sErr.textContent = err;
    sBox.classList.toggle('invalid', !!err && sq.value !== '');
    const ok = valid && grossC > 0 && !err;
    const realC = ok ? grossC - Math.round(q * a.avgCost * 100) : 0;
    const P = (s) => (privacy ? '$••••••' : s);
    const txt = {
      'ss-qty': ok ? (privacy ? '•••••• ALD' : fmtAld(q) + ' ALD') : '—',
      'ss-gross': ok ? P(U.usd(grossC / 100)) : '—',
      'ss-net': ok ? P(U.usd(grossC / 100)) : '—',
      'ss-real': ok ? P(U.susd(realC / 100) || '$0.00') : '—',
      'ss-rem': ok ? (privacy ? '•••••• ALD' : fmtAld((av - sellQ) / UNITS) + ' ALD') : '—',
      'ss-cash': ok ? P(U.usd((Math.round(a.usd * 100) + grossC) / 100)) : '—'
    };
    for (const k in txt) { const el = document.getElementById(k); if (el.textContent !== txt[k]) el.textContent = txt[k]; }
    const rc = $('#ss-real'), rcls = ok && !privacy ? U.dirClass(realC, 0.5) : '';
    if (rc._c !== rcls) { rc.className = rcls; rc._c = rcls; }
    sConfirm.disabled = !ok || sellBusy;
  }
  function openSell() {
    if (eng.account.ald <= 0) { toast('No ALD available to sell.'); return; }
    sellBusy = false; sellQ = null; sellErr = '';
    sq.value = ''; sRange.value = 0;
    sConfirm.textContent = 'Confirm Sell';
    openOverlay('sell');
    renderSell(0);
    updateUI();
  }
  function confirmSell() {
    if (sellBusy || sConfirm.disabled) return;
    const av = availU();
    if (sellQ == null || sellQ <= 0 || sellQ > av || sellErr) { renderSell(); return; }
    sellBusy = true;                                  // blocks double clicks / repeated Enter
    sConfirm.disabled = true; sConfirm.textContent = 'Executing…';
    const res = eng.sellAld(sellQ / UNITS);           // atomic, at the price at this instant
    if (!res.ok) {
      sellBusy = false; sConfirm.textContent = 'Confirm Sell';
      sellErr = res.reason; renderSell();
      return;
    }
    const r = res.rec;
    saveSession();
    closeOverlay();
    renderLedger(r.id);
    sellBusy = false;
    sellQ = null;
    const pxs = '$' + U.num(r.price, r.priceDec);
    toast('ALD sale completed', privacy
      ? ['Executed at ' + pxs + ' · fee $0.00', 'Reference ' + r.id + ' · amounts hidden']
      : ['Sold ' + fmtAld(r.qty) + ' ALD at ' + pxs, 'Net proceeds ' + U.usd(r.net) + ' · fee $0.00', 'Realized P&L ' + (U.susd(r.realized) || '$0.00') + ' · ' + r.id], 6500);
  }
  for (const b of sellBtns) b.addEventListener('click', () => { closePopover(); openSell(); });
  sRange.addEventListener('input', () => setPct(+sRange.value, true));
  for (const b of presets) b.addEventListener('click', () => setPct(+b.dataset.pct, false));
  sq.addEventListener('input', fromInput);
  sq.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); }); // only the Confirm Sell button executes
  sConfirm.addEventListener('click', confirmSell);
  eng.on('account', () => { renderLedger(); scheduleUI(); });

  /* ======================= full screen ======================= */
  const fsBtn = $('#btn-fs');
  const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
  fsBtn.addEventListener('click', async () => {
    try {
      if (!fsEl()) {
        const de = document.documentElement;
        const req = de.requestFullscreen || de.webkitRequestFullscreen;
        if (!req || !(document.fullscreenEnabled || document.webkitFullscreenEnabled)) throw new Error('unsupported');
        await req.call(de);
      } else {
        await (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      }
    } catch (err) {
      toast('Full screen is not available in this embedded view. Open the page in its own browser tab to use it.');
    }
  });
  const onFs = () => {
    const on = !!fsEl();
    fsBtn.querySelector('use').setAttribute('href', on ? '#i-min' : '#i-max');
    fsBtn.setAttribute('aria-label', on ? 'Exit full screen' : 'Enter full screen');
    fsBtn.title = on ? 'Exit full screen' : 'Full screen';
    chart.dirty = true;
  };
  document.addEventListener('fullscreenchange', onFs);
  document.addEventListener('webkitfullscreenchange', onFs);

  /* ======================= settings panel ======================= */
  const FORM = [
    { title: 'Starting account', note: 'Used when the simulation is reset. Your current balances only change if you press Apply.', fields: [
      { k: 'startHoldings', label: 'ALD holdings', type: 'num', step: 'any', apply: 'account' },
      { k: 'startUsd', label: 'USD cash', type: 'num', step: 'any', apply: 'account' },
      { k: 'avgCost', label: 'Average cost basis', hint: 'USD per ALD — drives unrealized P&L', type: 'num', step: 'any', apply: 'account' }
    ], computed: true, applyBtn: true },
    { title: 'Market', fields: [
      { k: 'supply', label: 'Circulating supply', hint: 'ALD — market cap = price × supply', type: 'num', step: '1' },
      { k: 'startPrice', label: 'Starting ALD price', hint: 'Requires a reset — used when the simulation is reset', type: 'num', step: 'any' }
    ] },
    { title: 'Market behaviour', note: 'Applies live without interrupting the market.', fields: [
      { k: 'neutralVol', label: 'Neutral volatility', type: 'range', min: 0.25, max: 2.5, step: 0.05 },
      { k: 'bullIntensity', label: 'Bull Market intensity', type: 'range', min: 0.25, max: 3, step: 0.05 },
      { k: 'tankIntensity', label: 'Tank Market intensity', type: 'range', min: 0.25, max: 3, step: 0.05 },
      { k: 'tradeFreq', label: 'Transaction frequency', hint: 'Scales trades per minute only — price impact is calibrated separately', type: 'range', min: 0.25, max: 3, step: 0.05 }
    ] },
    { title: 'Chart & display', fields: [
      { k: 'chartType', label: 'Chart type', type: 'select', options: [['candle', 'Candlesticks'], ['line', 'Line']] },
      { k: 'defaultTf', label: 'Default timeframe', type: 'select', options: Object.keys(TF).map((t) => [t, t]) },
      { k: 'hideBalance', label: 'Hide balances', hint: 'Masks portfolio value, holdings and P&L', type: 'bool' },
      { k: 'showScenario', label: 'Show scenario in status bar', hint: 'Small presenter indicator, off by default', type: 'bool' }
    ] },
    { title: 'Session', fields: [
      { k: 'persist', label: 'Save session in this browser', hint: 'Price, history, account and recent trades (local storage)', type: 'bool' },
      { k: 'resumeScenario', label: 'Resume active scenario after reload', hint: 'Off: always restart in Neutral Market', type: 'bool' }
    ] }
  ];
  function buildSettings() {
    const host = $('#settings-body');
    let html = '';
    for (const sec of FORM) {
      html += '<section class="set-sec"><div class="cap">' + sec.title + '</div>' + (sec.note ? '<p class="set-note">' + sec.note + '</p>' : '');
      for (const f of sec.fields) {
        const id = 'set-' + f.k;
        html += '<div class="field"><label for="' + id + '">' + f.label + (f.hint ? '<span class="hint">' + f.hint + '</span>' : '') + '</label>';
        if (f.type === 'num') html += '<input id="' + id + '" type="number" step="' + f.step + '" min="' + LIMITS[f.k][0] + '" max="' + LIMITS[f.k][1] + '">';
        else if (f.type === 'range') html += '<div class="rng"><input id="' + id + '" type="range" min="' + f.min + '" max="' + f.max + '" step="' + f.step + '"><output for="' + id + '"></output></div>';
        else if (f.type === 'select') html += '<select id="' + id + '">' + f.options.map((o) => '<option value="' + o[0] + '">' + o[1] + '</option>').join('') + '</select>';
        else html += '<span class="sw-wrap"><input id="' + id + '" class="switch" type="checkbox" role="switch"></span>';
        html += '</div>';
      }
      if (sec.computed) html += '<div class="computed"><span>Starting portfolio value at current price</span><b id="set-computed">—</b></div>';
      if (sec.applyBtn) html += '<div class="btn-row" style="margin-top:10px"><button class="btn" id="btn-apply-acct">Apply to current account</button></div>';
      html += '</section>';
    }
    html += '<section class="set-sec"><div class="cap">Reset</div><p class="set-note">Regenerates the market from the starting price and restores the starting account. Asks for confirmation.</p><button class="btn btn-danger" id="btn-reset-sim">Reset simulation…</button></section>';
    host.innerHTML = html;
    fillSettings();
    for (const sec of FORM) for (const f of sec.fields) {
      const el = $('#set-' + f.k);
      el.addEventListener(f.type === 'range' ? 'input' : 'change', () => applySetting(f, el));
    }
    $('#btn-reset-sim').addEventListener('click', () => openOverlay('confirm'));
    $('#btn-apply-acct').addEventListener('click', () => {
      eng.setAccount({ ald: settings.startHoldings, usd: settings.startUsd, avgCost: settings.avgCost });
      saveSession();
      toast('Current account set to ' + fmtAld(settings.startHoldings) + ' ALD and ' + U.usd(settings.startUsd) + ' USD cash. Transaction history kept.');
    });
  }
  function fillSettings() {
    for (const sec of FORM) for (const f of sec.fields) {
      const el = $('#set-' + f.k);
      if (f.type === 'bool') el.checked = !!settings[f.k];
      else if (f.type === 'range') { el.value = settings[f.k]; el.nextElementSibling.textContent = U.num(settings[f.k], 2) + '×'; }
      else el.value = settings[f.k];
    }
    updateComputed();
  }
  function updateComputed() {
    const c = $('#set-computed');
    if (c) c.textContent = U.usd(settings.startHoldings * eng.price + settings.startUsd);
  }
  function applySetting(f, el) {
    const k = f.k;
    if (f.type === 'num' || f.type === 'range') {
      let v = parseFloat(el.value);
      if (!U.isNum(v)) { el.value = settings[k]; return; }
      v = U.clamp(v, LIMITS[k][0], LIMITS[k][1]);
      settings[k] = v;
      if (f.type === 'range') el.nextElementSibling.textContent = U.num(v, 2) + '×';
      else el.value = v;
      if (f.apply === 'account') updateComputed();
      if (k === 'startPrice') toast('Starting price saved. It takes effect when the simulation is reset.');
    } else if (f.type === 'select') {
      if (k === 'chartType') { settings.chartType = el.value; chart.setType(el.value); syncToolbar(); }
      else if (k === 'defaultTf') { settings.defaultTf = el.value; chart.setTf(el.value); syncToolbar(); }
    } else {
      const v = el.checked;
      if (k === 'hideBalance') { setPrivacy(v); return; }
      settings[k] = v;
      if (k === 'persist') { if (v) saveSession(); else { store.del(KEY_SESSION); lastSaved = null; } }
      if (k === 'showScenario') syncHelp();
    }
    saveSettings();
    scheduleUI();
  }
  $('#confirm-yes').addEventListener('click', () => {
    closeOverlay();
    eng.reset();
    rebuildFeeds();
    renderLedger();
    lastPfVal = null;
    saveSession();
    fillSettings();
    toast('Simulation reset. Market restarted at $' + U.price(eng.price) + ' in Neutral Market.');
  });

  /* ======================= boot ======================= */
  buildSettings();
  rebuildFeeds();
  syncToolbar();
  syncHelp();
  setTab(settings.ui.tab);
  setView(settings.ui.view);
  setPrivacy(privacy);
  window.addEventListener('resize', () => { chart.dirty = true; });
  renderLedger();
  eng.start();
  renderBook();
  clockTick();
  updateUI();
  if (restored) toast('Previous session restored at $' + U.price(eng.price) + ' — ' + MODE_LABEL[eng.mode] + '.');
  else if (backedUp || scenarioChanged) toast('New simulated demo scenario started — synthetic history from 3 Nov 2026.', ['Your earlier saved simulation was kept separately in this browser and has not been changed.'], 7000);
})();
