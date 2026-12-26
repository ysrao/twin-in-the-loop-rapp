// rApp + xApp engine, v0.6. One to three downlink sectors, three slices, 0.5 ms slots.
// Compares: as configured | rApp only | rApp + xApp.
var RIC = (function () {
  const S = ['embb', 'urllc', 'mmtc'], SLOT = 0.5, PRB = 273, RE = 168, REPORT = 100, APPLY = 20, EVT = [10, 25], SECS = 45;
  const DISCARD = {embb: 300, urllc: 100, mmtc: 1000}, CHUNK = {embb: 12000, urllc: 2048, mmtc: 1024};
  const TB_PRB = {embb: 40, urllc: 14, mmtc: 14};           // PRBs in one transport block
  const SPREAD = {embb: 3, urllc: 2, mmtc: 2};              // SINR spread between users, dB
  const COVER = {embb: 0, urllc: 0, mmtc: -3};              // mMTC devices sit in weaker coverage
  const HARQ_RTT = 8, HARQ_MAX = {embb: 4, urllc: 2, mmtc: 4}, CQI_ERR = 1, USERS = 10, WARM = 3;
  // TS 38.214 Table 5.1.3.1-1 (64QAM), spectral efficiency for MCS 0-28
  const SE = [0.2344, 0.3066, 0.3770, 0.4902, 0.6016, 0.7402, 0.8770, 1.0273, 1.1758, 1.3262, 1.3281, 1.4766, 1.6953, 1.9141, 2.1602, 2.4063,
    2.5703, 2.5664, 2.7305, 3.0293, 3.3223, 3.6094, 3.9023, 4.2129, 4.5234, 4.8164, 5.1152, 5.3320, 5.5547];
  // Link curves from Sionna SYS (PHYAbstraction, 64QAM MCS table), for 40 PRB and 14 PRB blocks: the SINR in dB for 10 % BLER,
  // and the width in dB between 90 % and 10 % BLER. Sionna has no table for MCS 0-2; those follow the Shannon-type formula, shifted to meet MCS 3.
  const SYS = {big: {t: [null, null, null, -2.8, -2.38, -1.09, 0.48, 0.71, 2.47, 2.65, 3.03, 4.43, 4.61, 6.2, 6.52, 7.92, 8.32, 9.72, 10.48, 11.6, 12.7, 13.44, 14.75, 15.29, 16.81, 17.45, 18.64, 19.47], w: [null, null, null, 0.57, 0.83, 0.38, 1.84, 0.42, 1.9, 0.4, 0.74, 1.33, 0.6, 0.8, 0.75, 0.39, 0.76, 0.44, 0.98, 0.49, 1.33, 0.59, 1.37, 0.63, 1.38, 0.87, 0.99, 0.95]}, small: {t: [null, null, null, -2.81, -2.2, -1.09, 0.48, 0.71, 2.47, 2.52, 2.79, 4.31, 4.47, 6.05, 6.4, 7.77, 8.02, 9.61, 10.14, 11.46, 12.26, 13.4, 14.62, 15.18, 16.68, 17.29, 18.49, 19.21], w: [null, null, null, 0.88, 1.01, 0.38, 1.84, 0.42, 1.9, 0.43, 0.64, 1.88, 0.63, 1.69, 0.81, 0.64, 0.49, 1.59, 0.84, 0.46, 1.15, 0.58, 1.51, 0.61, 1.68, 0.77, 1.6, 0.89]}};
  const shannon = v => 10 * Math.log10(Math.pow(2, v / 0.75) - 1);
  const curve = c => { const off = c.t[3] - shannon(SE[3]); return {t: SE.map((v, m) => c.t[m] ?? shannon(v) + off - (m > 27 ? 1.5 : 0)), k: SE.map((_, m) => 4.394 / (c.w[m] ?? 0.8))}; };
  const BIG = curve(SYS.big), SMALL = curve(SYS.small), LINK = {embb: BIG, urllc: SMALL, mmtc: SMALL}, TH10 = BIG.t;
  // Spectral efficiency at 10 % BLER for a given SINR: straight lines between the Sionna points.
  const seOf = x => { if (x <= TH10[0]) return SE[0] * Math.pow(10, (x - TH10[0]) / 10); for (let m = 1; m < 29; m++) if (x < TH10[m]) return SE[m - 1] + (SE[m] - SE[m - 1]) * (x - TH10[m - 1]) / (TH10[m] - TH10[m - 1]); return SE[28]; };
  const bler = (sinr, m, s) => { const L = LINK[s]; return 1 / (1 + Math.exp(L.k[m] * (sinr - L.t[m]) + Math.log(9))); };
  const PROFILES = {balanced: [0.60, 0.20, 0.20], dl_heavy: [0.75, 0.15, 0.10], edge_protect: [0.50, 0.25, 0.25],
    fairness_first: [0.45, 0.25, 0.30], urllc_priority: [0.40, 0.45, 0.15], energy_lean: [0.55, 0.20, 0.25]};
  const EVENTS = {
    steady: {label: 'Steady traffic'},
    urllc: {label: 'URLLC burst', demand: {urllc: 2.8}},
    embb: {label: 'eMBB surge', demand: {embb: 1.35}},
    mmtc: {label: 'mMTC surge', demand: {mmtc: 2.2}},
    radio: {label: 'Radio gets worse', sinr: -3, bias: 2},
    wait: {label: 'Delay not caused by PRBs', hold: 15},
    gap: {label: 'URLLC burst, reports stop', demand: {urllc: 2.8}, gap: [15, 18]}};
  // cause_need: the rApp's precondition for starting a PRB move. A move may start only if the slice's load
  // needs more PRBs than the share it already has (needed > cause_need x share): queueing caused by a PRB
  // shortage. If the load fits the share, the delay has another cause and no movement is initiated at all.
  const RULE = {step: 0.05, breach: 3, hold_s: 5, stale_s: 1, fit: {embb: 0.9, urllc: 0.7, mmtc: 0.8}, busy: 0.9, give_up_s: 3, retry_s: 10, link_s: 1, min_tb: 200, cause_need: 1.0};
  const r = (x, d) => { const k = Math.pow(10, d); return Math.round(x * k) / k; };
  const map = f => { const o = {}; S.forEach((s, i) => { o[s] = f(s, i); }); return o; };
  const clip = (x, a, b) => Math.max(a, Math.min(b, x));

  function Rng(seed) { this.a = seed >>> 0; this.z = null; }
  Rng.prototype.u = function () {
    this.a = (this.a + 0x6D2B79F5) >>> 0; let t = this.a;
    t = Math.imul(t ^ (t >>> 15), t | 1) >>> 0; t = (t ^ (t + Math.imul(t ^ (t >>> 7), t | 61))) >>> 0;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  Rng.prototype.g = function () {
    if (this.z !== null) { const z = this.z; this.z = null; return z; }
    const m = Math.sqrt(-2 * Math.log(Math.max(this.u(), 1e-12))), a = 2 * Math.PI * this.u();
    this.z = m * Math.sin(a); return m * Math.cos(a);
  };

  // ---------- rApp: slow loop. Baselines and ranges, sent to the xApp as an A1 policy ----------
  const demandOf = load => ({embb: 0.65 * load, urllc: 0.10, mmtc: 0.10 * load}); // share of the cell's nominal bits
  function pickProfile(net, ref) { // ref: SINR at which the traffic was counted, if the plan changes the SINR // the profile whose tightest slice has the most room over its forecast PRB need
    const d = demandOf(net.load), need = map(s => d[s] * seOf(ref ?? net.sinr) / (0.9 * seOf(net.sinr + COVER[s])));
    const rows = Object.keys(PROFILES).map(k => ({name: k, shares: PROFILES[k], room: Math.min.apply(0, S.map((s, i) => PROFILES[k][i] / need[s]))}));
    const best = rows.reduce((a, b) => b.room > a.room + 1e-9 ? b : a);
    return {rows, best: best.name, need};
  }
  function correction(bias) { return Math.abs(bias) < 1 ? 0 : clip(-bias, -4, 4); }
  // PRB range: the span of the six profiles. URLLC and mMTC floors are raised to their forecast need; eMBB adapts, so it keeps the span's floor.
  // rApp settings for the gNB's own link adaptation (sent over O1 in a real network).
  // One HARQ retransmission takes about 4 ms: a slice whose delay target leaves no room for one gets a 1 % BLER target, the others 10 %.
  // ---------- twin gate on the slice plan ----------
  // The twin gives each sector's SINR. A range is approved only if every slice can still carry its forecast traffic at its
  // minimum share while the other two sectors are fully loaded. eMBB may be allowed to drop to a part of its need (keep).
  const SE_K = {embb: 0.845, urllc: 0.835, mmtc: 0.835}; // link curve with HARQ, calibrated once in steady traffic
  function gateRanges(net, ref, shares, mix, use, keep) {
    const worst = 10 * Math.log10(1 - mix + mix / Math.max(0.05, use)), need = pickProfile({sinr: net.sinr - worst, load: net.load}, ref).need;
    const span = map((s, i) => { const v = Object.values(PROFILES).map(p => p[i]); return [Math.min.apply(0, v), Math.max.apply(0, v)]; });
    const lo = map((s, i) => Math.min(shares[i], Math.ceil(100 * Math.max(span[s][0], need[s] * (s === 'embb' ? keep : 1)) - 1e-9) / 100));
    const tight = S.filter((s, i) => need[s] * (s === 'embb' ? keep : 1) > shares[i] + 1e-9);
    const out = map((s, i) => ({prb: [lo[s], Math.max(shares[i], Math.min(span[s][1], r(1 - S.filter(x => x !== s).reduce((a, x) => a + lo[x], 0), 2)))], olla: [0, 0], bler: [0.1, 0.1]}));
    return {ranges: out, need, worst, tight};
  }
  // What the twin says each PRB should carry, per slice. The counters are checked against this while the xApp runs.
  function twinSe(sinr) { return map(s => SE_K[s] * seOf(sinr + COVER[s])); }
  function blerTargets(targets) { return map(s => targets[s] < 5 ? 0.01 : 0.10); }
  // OLLA must be able to reach the whole link error, with room to spare.
  function ollaLimit(bias) { return Math.abs(bias) <= 3 ? 4 : Math.ceil(Math.abs(bias) + 2); }
  function prbRanges(need, shares) { return map((s, i) => ({prb: defaultRanges(0, need, shares)[s].prb, olla: [0, 0], bler: [0.1, 0.1]})); }
  function defaultRanges(corr, need, shares) {
    return map((s, i) => {
      const v = Object.values(PROFILES).map(p => p[i]);
      return {prb: [s === 'embb' ? Math.min.apply(0, v) : Math.min(shares[i], Math.max(Math.min.apply(0, v), Math.ceil(100 * need[s]) / 100)), Math.max.apply(0, v)],
        olla: s === 'urllc' ? [clip(corr - 4, -4, 4), clip(corr + 1, -4, 4)] : [clip(corr - 2, -4, 4), clip(corr + 2, -4, 4)],
        bler: s === 'urllc' ? [0.01, 0.10] : [0.10, 0.10]};
    });
  }
  function policy(run) { // to the xApp over A1: PRB ranges and targets. To the gNB over O1: link adaptation settings.
    return {a1: {policyType: 'TWIN_SliceRanges_3.0.0', scope: {cellId: run.cell}, statement: {profile: run.profile, priority: run.priority,
      slices: map((s, i) => ({prbShare: run.shares[i], prbShareRange: run.ranges[s].prb, delayTargetMs: run.targets[s]}))}},
      o1: {cellId: run.cell, mcsCap: run.cap, ollaLimitDb: run.limit, blerTarget: run.goal}};
  }

  // ---------- simulated gNB: scheduler, MCS choice and HARQ every slot ----------
  function Gnb(cfg, net, ev, seed) {
    this.cfg = cfg; this.net = net; this.ev = ev; this.rng = new Rng(seed); this.slot = 0;
    this.q = map(() => []); this.h = map(() => 0); this.retx = map(() => []); this.fade = map(() => 0); this.back = map(() => 0); this.target = map(() => 0.1); // back: the gNB's own OLLA, 0 or below
    this.dem = demandOf(net.load); this.cell = PRB * RE * seOf(net.sinrRef); this.reset();
  }
  Gnb.prototype.reset = function () { this.w = map(() => ({bits: 0, wait: 0, prb: 0, drop: 0, lost: 0, tb: 0, nack: 0, mcs: 0, capped: 0, off: 0, late: 0})); this.n = 0; };
  Gnb.prototype.step = function (targets) {
    const t = (this.slot - (this.warm || 0)) * SLOT / 1000, g = this.rng, on = t >= EVT[0] && t < EVT[1], ev = this.ev, now = this.slot;
    if (now % 40 === 0) S.forEach(s => { this.fade[s] = 0.9 * this.fade[s] + 0.436 * 0.8 * g.g(); });
    for (const s of S) {
      const q = this.q[s], w = this.w[s], c = this.cfg[s];
      const mult = on && ev.demand && ev.demand[s] || 1, n = this.dem[s] * mult * this.cell / CHUNK[s];
      const bits = Math.max(0, n + Math.sqrt(n) * g.g()) * CHUNK[s];
      if (bits > 0) { q.push([now, bits]); w.off += bits; }
      const lim = DISCARD[s] / SLOT;
      while (this.h[s] < q.length && now - q[this.h[s]][0] > lim) w.drop += q[this.h[s]++][1];
      let room = Math.floor(c.share * PRB);
      const mean = this.net.sinr - (this.rise || 0) + COVER[s] + this.fade[s] + (on ? ev.sinr || 0 : 0), bias = this.net.bias + (on ? ev.bias || 0 : 0);
      const held = s === 'urllc' && on && ev.hold ? ev.hold / SLOT : 0;
      const send = b => {
        room -= b.prb; w.prb += b.prb;
        const ok = g.u() >= bler(b.sinr + 10 * Math.log10(b.tx), b.mcs, s);
        if (b.tx === 1) { w.tb++; w.mcs += b.mcs; if (b.mcs >= this.net.cap) w.capped++; if (!ok) w.nack++;
          // The gNB's own OLLA: down on a NACK, slowly up on an ACK, never above the configured offset.
          if (this.net.full) { const g0 = this.net.goal[s], st = 0.1 / USERS; this.back[s] = clip(this.back[s] + (ok ? st * g0 / (1 - g0) : -st), -this.net.limit, this.net.limit); }
          else if (this.net.olla) { const g0 = this.target[s]; this.back[s] = clip(this.back[s] + (ok ? 0.1 * g0 / (1 - g0) : -0.1), -8, 0); } }
        if (ok) for (const p of b.parts) { const d = (now - p[0] + 1) * SLOT; w.bits += p[1]; w.wait += p[1] * d; if (d > targets[s]) w.late += p[1]; }
        else if (b.tx >= HARQ_MAX[s]) for (const p of b.parts) w.lost += p[1];
        else { b.tx++; b.due = now + HARQ_RTT; this.retx[s].push(b); }
      };
      const rq = this.retx[s];
      while (rq.length && rq[0].due <= now && rq[0].prb <= room) send(rq.shift());
      if (rq.length && rq[0].due <= now) continue;
      while (room > 0 && this.h[s] < q.length && now - q[this.h[s]][0] >= held) {
        const sinr = mean + SPREAD[s] * g.g(), est = sinr + bias + c.olla + this.back[s] + CQI_ERR * g.g();
        let m = 0; while (m < this.net.cap && LINK[s].t[m + 1] <= est) m++;
        const per = RE * SE[m], most = Math.min(room, TB_PRB[s]); let left = most * per; const parts = [];
        while (left > 1e-6 && this.h[s] < q.length && now - q[this.h[s]][0] >= held) {
          const x = q[this.h[s]], k = Math.min(left, x[1]); parts.push([x[0], k]); left -= k; x[1] -= k; if (x[1] <= 1e-6) this.h[s]++;
        }
        send({parts, prb: Math.min(most, Math.max(1, Math.ceil(most - left / per - 1e-9))), mcs: m, sinr, tx: 1, due: 0});
      }
      if (this.h[s] > 5000) { this.q[s] = q.slice(this.h[s]); this.h[s] = 0; }
    }
    this.slot++; this.n++;
  };
  Gnb.prototype.report = function () {
    const n = this.n, raw = this.w;
    const k = map(s => { const w = raw[s]; return {delay: w.bits ? w.wait / w.bits : null, used: w.prb / n / PRB, tb: w.tb, nack: w.nack, mcs: w.tb ? w.mcs / w.tb : null, capped: w.tb ? w.capped / w.tb : 0, offered: w.off, served: w.bits, prbs: w.prb}; });
    this.reset(); return [k, raw];
  };

  // ---------- xApp: fast loop. Moves PRBs, OLLA offset and BLER target inside the rApp's ranges ----------
  const NM = {embb: 'eMBB', urllc: 'URLLC', mmtc: 'mMTC'};
  function Xapp(run) {
    this.run = run; this.base = map((s, i) => ({share: run.shares[i], olla: run.corr, bler: run.ranges[s].bler[0]}));
    this.bler = map(s => this.base[s].bler);
    this.b = map(() => ({n: 0, busy: [], ok: null, limit: null, blocked: -1, other: false, late: -99, since: null, squeeze: -1}));
    this.l = map(() => ({tb: 0, nack: 0, capped: 0, k: 0, since: 0, edge: false})); this.last = null; this.stale = false; this.v5 = false;
    this.win = map(() => []); this.first = run.order === 'mcs' || run.order === 'mcs+check'; this.check = run.order === 'mcs+check'; this.up = run.order === 'up' || run.order === 'mcs-up'; this.careful = run.order === 'careful' || this.up || run.order === 'v5'; this.v5 = run.order === 'v5'; this.loosenFirst = run.order === 'mcs-up'; this.first = this.first || this.careful;
  }
  // run.order: 'both' = MCS and PRB rules side by side; 'mcs' = fix MCS before moving PRBs;
  // 'mcs+check' = the same, and take PRBs that another slice is using only if the estimate says they will be enough.
  // 'careful' = MCS first; then only the PRBs needed, from slices with PRBs to spare; then more HARQ; PRBs in use come last.
  // 'mcs-up' = raise MCS whenever BLER leaves room, then let BLER rise to the rApp's maximum, and only then move PRBs.
  // Is this slice's MCS still being corrected? Looks at the last 0.3 s. Never holds PRB moves for more than 3 s.
  Xapp.prototype.mcsFirst = function (t, s) {
    const b = this.b[s], w = this.win[s].slice(-3), tb = w.reduce((a, x) => a + x.tb, 0), nack = w.reduce((a, x) => a + x.nack, 0);
    if (this.v5) { // MCS is settled when BLER is near its target, or MCS cannot go higher
      const g0 = this.run.goal[s], b0 = nack / Math.max(1, tb), cap = w.reduce((a, x) => a + x.capped, 0) / Math.max(1, w.length) > 0.5;
      return tb >= 60 && t - b.since < 3 && (b0 > 2 * Math.max(g0, 0.03) || (g0 >= 0.05 && b0 < 0.5 * g0 && !cap));
    }
    const top = this.run.ranges[s].olla[1], capped = w.reduce((a, x) => a + x.capped, 0) / Math.max(1, w.length) > 0.5;
    if (this.up && tb >= 60 && nack / tb < 0.6 * this.bler[s] && !capped && this.olla[s] < top - 0.1 && t - b.since < 3) return true; // BLER has room: raise MCS first
    if (this.run.gnbOlla) return false;
    return tb >= 60 && nack / tb > 2 * Math.max(this.bler[s], 0.03) && !this.l[s].edge && t - b.since < 3;
  };
  // Share of the cell this slice needs, from the last second: data arriving divided by data carried per PRB.
  Xapp.prototype.needed = function (s) { return this.v5 ? Math.max(this.neededOver(s, 10), this.neededOver(s, 3)) : this.neededOver(s, 10); };
  Xapp.prototype.neededOver = function (s, n) {
    const w = this.win[s].slice(-n), sum = f => w.reduce((a, x) => a + x[f], 0), slots = w.length * REPORT / SLOT;
    return sum('served') ? sum('offered') / (sum('served') / Math.max(1, sum('prbs'))) / slots / PRB : 1;
  };
  // Returns {cfg, log}: the settings wanted next, or null cfg for no change
  Xapp.prototype.report = function (t, k, cfg) {
    this.last = t; this.stale = false;
    if (this.run.twin) { const v = this.verify(t, k, cfg); if (v) return v; }
    const c = map(s => ({share: cfg[s].share, olla: cfg[s].olla})), log = []; this.olla = map(s => cfg[s].olla);
    S.forEach(s => { this.win[s].push(k[s]); if (this.win[s].length > 10) this.win[s].shift(); });
    if (this.run.only !== 'prb') for (const s of S) if (!this.run.fullOlla) this.link(t, s, k[s], c, log);        // run.only: test one half of the xApp alone
    if (this.run.only !== 'mcs') for (const s of this.run.priority) this.prb(t, s, k, c, log);
    return {cfg: log.some(d => d.change) ? c : null, log};
  };
  // Guard rail while running: compare the counters with the twin. If PRBs carry far less than the twin said, its approval no longer holds.
  Xapp.prototype.verify = function (t, k, cfg) {
    const G = {tol: 0.12, back: 0.07, n: 20, hold: 5}; this.vw = this.vw || []; this.vw.push([S.reduce((a, s) => a + k[s].served, 0), S.reduce((a, s) => a + k[s].prbs * this.run.twin[s] * RE, 0)]); if (this.vw.length > G.n) this.vw.shift();
    const w = this.vw.length < G.n ? this.vw : this.vw, ratio = this.vw.length < 10 ? 1 : w.reduce((a, x) => a + x[0], 0) / Math.max(1, w.reduce((a, x) => a + x[1], 0)); this.ratio = ratio;
    if (!this.stopped) {
      if (ratio >= 1 - G.tol) return null;
      this.stopped = t; this.good = null; const B = this.base, moved = S.some(s => Math.abs(cfg[s].share - B[s].share) > 1e-6);
      S.forEach(s => { this.b[s] = {n: 0, busy: [], ok: null, limit: null, blocked: -1, other: false, late: -99, since: null, squeeze: -1}; this.win[s] = []; });
      return {cfg: moved ? map(s => ({share: B[s].share, olla: B[s].olla})) : null, log: [{t, s: 'all', knob: 'Twin', change: moved, what: 'Twin contradicted', why: `PRBs carry ${Math.round(100 * (1 - ratio))}% less than the twin predicted; back to the approved baseline. ${this.run.onFail === 'stop' ? 'No more moves' : 'Only spare PRBs may move'} until the twin fits again`}]};
    }
    if (ratio < 1 - G.back) this.good = null; else if (this.good === null) this.good = t;
    if (this.good !== null && t - this.good >= G.hold) { this.stopped = null; return this.run.onFail === 'stop' ? {cfg: null, log: [{t, s: 'all', knob: 'Twin', what: 'Twin confirmed again', why: `counters within ${100 * G.back}% of the twin for ${G.hold} s`}]} : null; }
    return this.run.onFail === 'stop' ? {cfg: null, log: []} : null; // null: go on with the normal rules, which then use spare PRBs only
  };
  Xapp.prototype.link = function (t, s, k, c, log) {
    const l = this.l[s], rg = this.run.ranges[s].olla, goal = this.bler[s];
    l.tb += k.tb; l.nack += k.nack; l.capped += k.capped; l.k++;
    const urgent = this.first && l.k >= 3 && l.tb >= 60 && (!this.run.gnbOlla && l.nack / l.tb > 2 * Math.max(goal, 0.03) || this.up && this.b[s].since !== null && l.nack / l.tb < 0.6 * goal); // far too many failures: do not wait a full second
    if (!urgent && (t - l.since < RULE.link_s - 1e-9 || l.tb < RULE.min_tb)) return;
    const b = l.nack / l.tb, atCap = l.capped / l.k > 0.5; Object.assign(l, {tb: 0, nack: 0, capped: 0, k: 0, since: t});
    if (b < goal * 1.3 && b > goal / 1.6) { l.edge = false; return; }
    if (b > goal && this.run.gnbOlla) return;               // too many failures: the gNB lowers MCS itself
    if (b < goal && atCap) return;
    const want = c[s].olla + clip(0.5 * Math.log(goal / Math.max(b, 0.0005)), -1, 1), to = r(clip(want, rg[0], rg[1]), 2);
    const why = `first-transmission BLER ${(100 * b).toFixed(1)}%, target ${r(100 * goal, 1)}%`;
    if (Math.abs(to - c[s].olla) < 0.1) {
      if (!l.edge && Math.abs(want - to) > 0.1) { l.edge = true; log.push({t, s, knob: 'MCS', what: 'At the OLLA limit', from: c[s].olla, to: c[s].olla, unit: 'dB', why: why + "; the rApp's range allows no more"}); }
      return;
    }
    l.edge = false;
    log.push({t, s, knob: 'MCS', change: true, what: to > c[s].olla ? 'Raise MCS' : 'Lower MCS', from: c[s].olla, to, unit: 'dB', why}); c[s].olla = to;
  };
  Xapp.prototype.prb = function (t, s, k, c, log) {
    const b = this.b[s], R = RULE, rg = this.run.ranges, tgt = this.run.targets[s], pr = this.run.priority, d = k[s].delay || 0, base = this.base;
    const move = (what, to, why) => {
      log.push({t, s, knob: 'PRB', change: true, what, from: c[s].share, to: to[s], unit: '%', why});
      S.forEach(x => { c[x].share = r(to[x], 4); }); S.forEach(x => { this.b[x].n = 0; this.b[x].busy = []; this.b[x].ok = null; });
    };
    const shares = () => map(x => c[x].share);
    if (log.some(x => x.knob === 'PRB' && x.change)) return;   // one PRB move per report
    if (d > tgt) {
      b.n++; b.ok = null; b.late = t; if (b.since === null) b.since = t;
      // A trade that makes a lower-priority slice late and still leaves this one late is undone.
      const hurt = pr.filter(x => pr.indexOf(x) > pr.indexOf(s) && c[x].share < base[x].share - 1e-6 && this.b[x].since !== null && t - this.b[x].since >= 0.5);
      if (hurt.length && c[s].share > base[s].share + 1e-6 && t - b.since >= 1.5) {
        b.limit = null; b.squeeze = t + R.retry_s;
        return move('Give PRBs back', map(x => base[x].share), `still late at ${d.toFixed(0)} ms, and ${hurt.map(x => NM[x]).join(' and ')} became late too`);
      } b.busy.push(k[s].used / c[s].share);
      if (b.limit !== null && t - b.limit >= R.give_up_s - 1e-9 && c[s].share > base[s].share + 1e-6) {
        b.limit = null; b.blocked = t + R.retry_s;
        return move('Give PRBs back', map(x => base[x].share), `extra PRBs did not bring the delay under ${tgt} ms`);
      }
      if (b.n < R.breach) return;
      const use = b.busy.reduce((x, y) => x + y, 0) / b.busy.length; b.n = 0; b.busy = [];
      if (use < R.busy) {
        if (!b.other) { b.other = true; log.push({t, s, knob: 'PRB', what: 'Not a PRB shortage', from: c[s].share, to: c[s].share, unit: '%', why: `delay ${d.toFixed(1)} ms but only ${(100 * use).toFixed(0)}% of its PRBs used`}); }
        return;
      }
      // The rApp's precondition for movement, verified before a move starts: packets are waiting (the slice
      // is late at its PRB ceiling, above) and the queueing must be caused by a PRB shortage — the load needs
      // more PRBs than the share the slice already has. If the load fits its share, the delay has another
      // cause (say packets held before the scheduler): more PRBs cannot help, so no move is initiated and
      // no give-back question arises. Give-back stays the plan behaviour below and in the checks above.
      const needNow = this.needed(s);
      if (needNow <= R.cause_need * c[s].share) {
        if (!b.other) { b.other = true; log.push({t, s, knob: 'PRB', what: 'Not a PRB shortage', from: c[s].share, to: c[s].share, unit: '%', why: `delay ${d.toFixed(1)} ms but its load needs only ${(100 * needNow).toFixed(0)}% of the cell against the ${(100 * c[s].share).toFixed(0)}% it already has; the delay is not queueing for PRBs, so no move starts`}); }
        return;
      }
      if (t < b.blocked) return;
      if (this.first && this.mcsFirst(t, s)) {
        if (!b.told) { b.told = true; log.push({t, s, knob: 'PRB', what: 'Wait for MCS', from: c[s].share, to: c[s].share, unit: '%', why: `delay ${d.toFixed(1)} ms; correct MCS before moving PRBs`}); }
        return;
      }
      if (this.careful) return this.carefulMove(t, s, d, c, log, move);
      // Idle PRBs first, from any slice; then PRBs a lower-priority slice is using, down to the rApp's floor.
      let need = Math.min(R.step, rg[s].prb[1] - c[s].share); const to = shares(), from = [];
      const others = pr.slice().reverse().filter(x => x !== s);
      const take = (x, most) => { const a = Math.min(need, most, to[x] - rg[x].prb[0]); if (a > 0.004) { to[x] -= a; to[s] += a; need -= a; if (!from.includes(NM[x])) from.push(NM[x]); } };
      others.filter(x => t - this.b[x].late > R.hold_s).forEach(x => take(x, to[x] - k[x].used / R.fit[x])); // a slice that was late in the last 5 s has nothing idle
      const low = others.filter(x => pr.indexOf(x) > pr.indexOf(s)), reach = Math.min(rg[s].prb[1], c[s].share + low.reduce((a, x) => a + Math.max(0, c[x].share - rg[x].prb[0]), 0) + others.filter(x => !low.includes(x)).reduce((a, x) => a + Math.max(0, c[x].share - Math.max(rg[x].prb[0], k[x].used / R.fit[x])), 0));
      const want = this.check ? this.needed(s) : 0, enough = want <= reach;
      if (!enough && !from.length && !b.short) { b.short = true; log.push({t, s, knob: 'PRB', what: 'Not enough PRBs to help', from: c[s].share, to: c[s].share, unit: '%', why: `needs about ${(100 * want).toFixed(0)}% of the cell, at most ${(100 * reach).toFixed(0)}% is available; other slices keep theirs`}); }
      if (enough && t >= b.squeeze) others.filter(x => pr.indexOf(x) > pr.indexOf(s)).forEach(x => take(x, 1));
      const why = `delay ${d.toFixed(1)} ms, target ${tgt} ms`;
      if (from.length) b.limit = null;
      if (from.length) return move('Give more PRBs', to, `${why}; taken from ${from.join(' and ')}`);
      // No PRBs left to take: carry more bits per PRB by accepting more HARQ retransmissions.
      const hi = rg[s].bler[1];
      if (this.bler[s] < hi - 1e-9) {
        const old = this.bler[s]; this.bler[s] = hi;
        log.push({t, s, knob: 'BLER', what: 'Accept more HARQ', from: old, to: hi, unit: '%', why: why + '; no PRBs to take, so aim for a higher MCS'}); return;
      }
      if (b.limit === null) { b.limit = t; log.push({t, s, knob: 'PRB', what: 'At the limit', from: c[s].share, to: c[s].share, unit: '%', why: why + '; nothing left to change inside the ranges'}); }
      return;
    }
    b.n = 0; b.busy = []; b.other = false; b.limit = null; b.since = null; b.told = false; b.short = false; if (b.ok === null) b.ok = t;
    const waiting = this.v5 && pr.some(x => x !== s && c[x].share < base[x].share - 1e-6 && this.b[x].since !== null); // a slice that gave PRBs is late
    if (t - b.ok < (waiting ? 1 : R.hold_s) - 1e-9) return;
    if (this.bler[s] > base[s].bler + 1e-9 && t >= (b.keep || 0) && k[s].used < 0.7 * c[s].share) {
      const old = this.bler[s]; this.bler[s] = base[s].bler; b.ok = t; b.tight = t;
      log.push({t, s, knob: 'BLER', what: 'Back to fewer retransmissions', from: old, to: base[s].bler, unit: '%', why: `on target for ${R.hold_s} s with spare PRBs`}); return;
    }
    const extra = c[s].share - base[s].share;
    if (extra <= 1e-6) return;
    const a = Math.min(R.step, extra);
    if (k[s].used > R.fit[s] * (c[s].share - a)) return;
    const to = shares(); let left = a;
    pr.filter(x => x !== s).forEach(x => { const m = Math.min(left, Math.max(0, base[x].share - to[x])); to[x] += m; to[s] -= m; left -= m; });
    if (left < a - 1e-6) move('Return PRBs', to, `on target for ${R.hold_s} s, using ${(100 * k[s].used).toFixed(0)}% of the cell`);
  };
  Xapp.prototype.loosen = function (t, s, log, why) { // allow more HARQ, so the MCS can rise
    const b = this.b[s], old = this.bler[s], hi = this.run.ranges[s].bler[1]; this.bler[s] = hi; b.wait = t + 1.5;
    if (t - (b.tight ?? -99) < 5) b.keep = t + 15;       // it was late again soon after going back: keep it longer
    log.push({t, s, knob: 'BLER', what: 'Accept more HARQ', from: old, to: hi, unit: '%', why: why + '; aim for a higher MCS'});
  };
  Xapp.prototype.carefulMove = function (t, s, d, c, log, move) {
    const b = this.b[s], rg = this.run.ranges, pr = this.run.priority, R = RULE, others = pr.slice().reverse().filter(x => x !== s), low = others.filter(x => pr.indexOf(x) > pr.indexOf(s));
    const need = map(x => this.needed(x) / R.fit[x]), why = `delay ${d.toFixed(1)} ms, target ${this.run.targets[s]} ms`, say = (what, w) => log.push({t, s, knob: 'PRB', what, from: c[s].share, to: c[s].share, unit: '%', why: w});
    if (this.loosenFirst && this.bler[s] < rg[s].bler[1] - 1e-9) return this.loosen(t, s, log, why);
    let left = Math.min(rg[s].prb[1] - c[s].share, clip(need[s] - c[s].share, 0.02, 2 * R.step)); const to = map(x => c[x].share), from = [];
    const take = (x, most) => { const a = Math.min(left, most, to[x] - rg[x].prb[0]); if (a > 0.004) { to[x] -= a; to[s] += a; left -= a; if (!from.includes(NM[x])) from.push(NM[x]); } };
    others.filter(x => t - this.b[x].late > R.hold_s).sort((x, y) => (to[y] - need[y]) - (to[x] - need[x])).forEach(x => take(x, to[x] - need[x]));
    if (from.length) { b.limit = null; return move('Give more PRBs', to, `${why}; spare PRBs from ${from.join(' and ')}`); }
    if (this.bler[s] < rg[s].bler[1] - 1e-9) {
      return this.loosen(t, s, log, why + '; no slice has PRBs to spare');
    }
    const queue = d > 3 * this.run.targets[s] && this.needed(s) > 1.2 * c[s].share; // far short: no point waiting for the MCS to rise
    if (t < (b.wait || 0) && !queue) return;
    const reach = Math.min(rg[s].prb[1], c[s].share + low.reduce((a, x) => a + Math.max(0, c[x].share - rg[x].prb[0]), 0)), want = this.needed(s);
    if (want > reach) { if (!b.short) { b.short = true; say('Not enough PRBs to help', `needs about ${(100 * want).toFixed(0)}% of the cell, at most ${(100 * reach).toFixed(0)}% is available; other slices keep theirs`); } }
    else if (t >= b.squeeze && !this.stopped) { if (this.v5) left = Math.min(rg[s].prb[1] - c[s].share, clip(want / 0.9 - c[s].share, 0.02, 2 * R.step)); low.forEach(x => take(x, 1)); } // from PRBs in use: no more than needed
    if (from.length) { b.limit = null; return move('Give more PRBs', to, `${why}; taken from ${from.join(' and ')}, which comes after ${NM[s]}`); }
    if (b.limit === null) { b.limit = t; say('At the limit', why + '; nothing left to change inside the ranges'); }
  };
  Xapp.prototype.tick = function (t, cfg) {
    if (this.last === null || this.stale || t - this.last <= RULE.stale_s) return {cfg: null, log: []};
    this.stale = true; const B = this.base; S.forEach(s => { this.bler[s] = B[s].bler; this.b[s] = {n: 0, busy: [], ok: null, limit: null, blocked: -1, other: false, late: -99, since: null, squeeze: -1}; });
    return {cfg: map(s => ({share: B[s].share, olla: B[s].olla})),
      log: [{t, s: 'all', knob: 'All', change: true, what: "Fall back to the rApp's settings", why: `no KPM report for more than ${RULE.stale_s} s`}]};
  };

  // One sector. block() runs one 100 ms report period; rise = extra interference (dB) from the other sectors.
  function sector(run, which) {
    const ev = EVENTS[run.event], opt = which !== 'asbuilt';
    const cfg = map((s, i) => ({share: opt ? run.shares[i] : run.asbuilt[i], olla: run.fullOlla ? 0 : opt ? run.corr : 0}));
    const net = {sinr: run.net.sinr + (opt ? run.sinrGain || 0 : 0) - (run.drift || 0), sinrRef: run.net.sinr, load: run.net.load, bias: run.net.bias, cap: run.cap, olla: run.gnbOlla, full: run.fullOlla, goal: opt ? run.goal : run.asbuiltGoal, limit: opt ? run.limit : run.asbuiltLimit};
    const g = new Gnb(cfg, net, ev, run.seed), x = which === 'xapp' ? new Xapp(run) : null; if (x && run.gnbOlla) S.forEach(s => { g.target[s] = x.bler[s]; }); const per = REPORT / SLOT;
    const ser = {t: [], delay: map(() => []), share: map(() => []), olla: map(() => []), mcs: map(() => []), ratio: []}, log = [], tot = map(() => ({})), over = map(() => 0), seen = map(() => 0), evb = map(() => 0);
    if (run.fullOlla) { // the gNB has been running for a while before the test starts
      S.forEach(s => { g.back[s] = clip(-net.bias - (net.goal[s] < 0.05 ? 1.2 : 0), -net.limit, net.limit); });
      g.ev = EVENTS.steady; for (let n = 0; n < WARM * 1000 / SLOT; n++) g.step(run.targets); g.reset(); g.ev = ev; g.warm = g.slot;
    }
    let pend = null, k = 0, rises = 0;
    let used = 0;
    const block = rise => { g.rise = rise; rises += rise; for (let n = 0; n < per; n++, k++) {
      if (pend && k >= pend[0]) { g.cfg = pend[1]; pend = null; }
      g.step(run.targets);
      if ((k + 1) % per) continue;
      used = S.reduce((a, s) => a + g.w[s].prb, 0) / g.n / PRB;
      const t = r((k + 1) * SLOT / 1000, 1), [kpm, raw] = g.report(); ser.t.push(t); if (x) ser.ratio.push(x.ratio === undefined ? null : r(100 * x.ratio, 1));
      S.forEach(s => {
        for (const f in raw[s]) tot[s][f] = (tot[s][f] || 0) + raw[s][f];
        const d = kpm[s].delay; if (d !== null) { seen[s]++; if (d > run.targets[s]) over[s]++; }
        if (t > EVT[0] && t <= EVT[1]) evb[s] += raw[s].bits;
        ser.delay[s].push(d === null ? null : r(d, 2)); ser.share[s].push(r(100 * g.cfg[s].share, 2)); ser.olla[s].push(r(g.cfg[s].olla + g.back[s], 2)); ser.mcs[s].push(kpm[s].mcs === null ? null : r(kpm[s].mcs, 2));
      });
      if (x) {
        const lost = ev.gap && t > ev.gap[0] && t <= ev.gap[1], o = lost ? x.tick(t, g.cfg) : x.report(t, kpm, g.cfg);
        if (run.gnbOlla) S.forEach(s => { g.target[s] = x.bler[s]; });
        o.log.forEach(d => log.push(d)); if (o.cfg) pend = [k + 1 + APPLY / SLOT, o.cfg];
      }
    } return used; };
    const done = () => { const kpi = map(s => { const w = tot[s]; return {over_s: r(over[s] * REPORT / 1000, 1), late_pct: r(100 * (w.late + w.drop + w.lost) / w.off, 2), mbps: r(w.bits / SECS / 1e6, 2), event_mbps: r(evb[s] / (EVT[1] - EVT[0]) / 1e6, 2),
      lost_pct: r(100 * (w.drop + w.lost) / w.off, 2), bler_pct: r(100 * w.nack / w.tb, 1), mcs: r(w.mcs / w.tb, 1), prb_pct: r(100 * w.prb / (SECS * 1000 / SLOT) / PRB, 1), delay_ms: r(w.wait / w.bits, 1)}; });
    return {series: ser, kpi, log, final: map(s => ({share: g.cfg[s].share, olla: g.cfg[s].olla})), rise_db: r(rises / (SECS * 1000 / REPORT), 2)}; };
    return {block, done};
  }
  // All sectors together. mix = the share of a sector's noise-plus-interference that comes from the other sectors
  // when they carry their forecast load (1.06 matches the PRB use of a steady run), so normal traffic leaves the measured SINR as it is. Their PRB use in the last 100 ms scales that share up or down.
  function* tower(runs, which, mix) {
    const sec = runs.map(q => sector(q, which)), ref = runs.map(q => Math.min(1, Math.max(0.05, 1.06 * S.reduce((a, s) => a + q.need[s], 0))));
    let use = ref.slice();
    for (let b = 0; b < SECS * 1000 / REPORT; b++) {
      const rise = runs.map((_, i) => {
        const o = runs.map((_, j) => j).filter(j => j !== i); if (!o.length || !mix) return 0;
        const now = o.reduce((a, j) => a + use[j], 0), then = o.reduce((a, j) => a + ref[j], 0);
        const m = Array.isArray(mix) ? mix[i] : mix; return 10 * Math.log10(1 - m + m * now / then);
      });
      use = sec.map((x, i) => x.block(rise[i]));
      if (b % 25 === 24) yield b;
    }
    return sec.map(x => x.done());
  }
  function simulate(run, which) { const x = sector(run, which); for (let b = 0; b < SECS * 1000 / REPORT; b++) x.block(0); return x.done(); }
  return {S, NM, PROFILES, EVENTS, EVT, SECS, HARQ_MAX, pickProfile, correction, defaultRanges, prbRanges, blerTargets, ollaLimit, gateRanges, twinSe, policy, simulate, tower, bler, TH10, SE, seOf, PRB};
})();
if (typeof module !== 'undefined') module.exports = RIC;
