// Compare processing variants of the liveness check on saved recordings:
//   node test/compare.js runs/<day>/*_hold_*.json
// Thresholds are refit per variant (best on all data) and also scored leave-one-round-out.
const fs = require('fs');
const D = require('../dsp.js');

const f32 = (b64) => { const b = Buffer.from(b64, 'base64'); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };
const LIVE = 'face-move';
const ATTACKS = ['screen-move', 'phone-move-screen', 'paper-move', 'face-still'];
const lags = [];
for (let l = -150; l <= 150; l += 25) lags.push(l);
const VARIANTS = {
  'old (hard edges)': { edgeHz: 0, trimEnd: false },
  'old + lag search': { lagsMs: lags, edgeHz: 0, trimEnd: false },
  'current (soft edges + end trim)': {},
  'all three': { lagsMs: lags, edgeHz: 0.2, trimEnd: true },
  'soft+trim, fixed +25ms': { lagsMs: [25], edgeHz: 0.2, trimEnd: true },
  'soft+trim, fixed +40ms': { lagsMs: [40], edgeHz: 0.2, trimEnd: true },
  'soft+trim, fixed +50ms': { lagsMs: [50], edgeHz: 0.2, trimEnd: true },
};
const only = process.env.ONLY ? process.env.ONLY.split('|') : null;
for (const k of Object.keys(VARIANTS)) if (only && !only.includes(k)) delete VARIANTS[k];

// load once
const recs = [];
for (const path of process.argv.slice(2)) {
  const d = JSON.parse(fs.readFileSync(path, 'utf8'));
  if (!d.motion || ![LIVE, ...ATTACKS].includes(d.target)) continue;
  const p = d.params;
  const corr = D.analyticXcorr(f32(d.recording), D.makeChirp(p.fs, p.f0, p.f1, p.dur));
  const { perChirp } = D.extractProfiles(corr, d.anchors, d.pre, Math.ceil(D.distanceToLag(0.8, p.fs)) + 1);
  recs.push({ t: d.target, round: d.round, perChirp, d });
}

const rule = (m, A, B, Dm) => m.indep > A && m.explained < B && m.movingAtM * 100 >= Dm;
function fit(rows) { // pick A, B from candidate values; distance fixed at 19 cm
  let best = null;
  const As = [...new Set(rows.map((r) => r.m.indep))].sort((a, b) => a - b).map((x) => x - 1e-6);
  const Bs = [...new Set(rows.map((r) => r.m.explained))].sort((a, b) => a - b).map((x) => x + 1e-6);
  for (const A of As) for (const B of Bs) {
    const acc = rows.filter((r) => rule(r.m, A, B, 19) === (r.t === LIVE)).length;
    if (!best || acc > best.acc) best = { acc, A, B };
  }
  return best;
}
const score = (rows, A, B) => Object.fromEntries([LIVE, ...ATTACKS].map((t) => {
  const s = rows.filter((r) => r.t === t);
  return [t, `${s.filter((r) => rule(r.m, A, B, 19) === (t === LIVE)).length}/${s.length}`];
}));

for (const [name, opt] of Object.entries(VARIANTS)) {
  const rows = recs.map((r) => {
    const p = r.d.params;
    const m = D.movementFeatures(r.perChirp, {
      fs: p.fs, period: p.period, f0: p.f0, f1: p.f1, pre: r.d.pre,
      motion: r.d.motion.rows, playStartPerfMs: r.d.playStartPerfMs, ...opt,
    });
    return { ...r, m };
  });
  const cur = score(rows, 13, 0.65);
  const all = fit(rows);
  // leave-one-round-out
  const held = {};
  for (const k of [1, 2]) {
    const f = fit(rows.filter((r) => r.round !== k));
    const s = score(rows.filter((r) => r.round === k), f.A, f.B);
    for (const [t, v] of Object.entries(s)) {
      const [a, b] = v.split('/').map(Number);
      const [pa, pb] = (held[t] || '0/0').split('/').map(Number);
      held[t] = `${pa + a}/${pb + b}`;
    }
  }
  const pm = rows.filter((r) => r.t === 'phone-move-screen').map((r) => `${(r.m.explained * 100).toFixed(0)}%@${r.m.lagMs}ms`);
  console.log(`\n== ${name}`);
  console.log('  thresholds 13 / 65% / 19cm:', JSON.stringify(cur));
  console.log('  held-out (fit on one round):', JSON.stringify(held));
  console.log('  face-move explained:', rows.filter((r) => r.t === LIVE).map((r) => (r.m.explained * 100).toFixed(0) + '%').join(' '));
  console.log('  phone-move explained@lag:', pm.join(' '));
}
