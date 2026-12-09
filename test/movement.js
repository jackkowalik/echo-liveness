// Run the in-page movement features on saved recordings: node test/movement.js runs/<day>/*.json
const fs = require('fs');
const D = require('../dsp.js');
const f32 = (b64) => { const b = Buffer.from(b64, 'base64'); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };
const byTarget = {};
for (const path of process.argv.slice(2)) {
  const d = JSON.parse(fs.readFileSync(path, 'utf8'));
  if (!d.motion || !['face-move', 'screen-move', 'face-still', 'phone-move-screen', 'paper-move', 'check'].includes(d.target)) continue;
  const p = d.params;
  const chirp = D.makeChirp(p.fs, p.f0, p.f1, p.dur);
  const corr = D.analyticXcorr(f32(d.recording), chirp);
  const len = Math.ceil(D.distanceToLag(0.8, p.fs)) + 1;
  const { perChirp } = D.extractProfiles(corr, d.anchors, d.pre, len);
  const m = D.movementFeatures(perChirp, {
    fs: p.fs, period: p.period, f0: p.f0, f1: p.f1, pre: d.pre,
    motion: d.motion.rows, playStartPerfMs: d.playStartPerfMs,
  });
  (byTarget[d.target] ||= []).push(`${m.indep.toFixed(1)}/${(m.explained * 100).toFixed(0)}%/${(m.movingAtM * 100).toFixed(0)}cm`);
}
for (const [t, v] of Object.entries(byTarget)) console.log(t.padEnd(18), v.join('  '));
