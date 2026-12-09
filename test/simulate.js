// Offline check of the DSP with synthetic recordings: node test/simulate.js
// Builds a fake room (direct path + static desk reflection), then adds either one flat
// reflector or a cluster of face-like reflections, and checks the metrics tell them apart.
const D = require('../dsp.js');

const fs = 48000, f0 = 2000, f1 = 22000;
const chirp = D.makeChirp(fs, f0, f1, 0.02);
const count = 8, period = Math.round(0.1 * fs);
const seq = D.makeSequence(chirp, count, period);

let seed = 1;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;

// Fractional-delay add via windowed sinc so echoes are not snapped to whole samples.
function addEcho(out, src, delaySamples, gain) {
  const base = Math.floor(delaySamples), frac = delaySamples - base;
  for (let t = -8; t <= 8; t++) {
    const x = t - frac;
    const s = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    const w = 0.5 + 0.5 * Math.cos((Math.PI * x) / 9);
    const g = gain * s * w;
    const off = base + t;
    for (let i = 0; i < src.length; i++) {
      const j = i + off;
      if (j >= 0 && j < out.length) out[j] += g * src[i];
    }
  }
}

function record(latency, echoes) {
  const out = new Float32Array(seq.length + latency + 6000);
  addEcho(out, seq, latency, 1.0); // direct path
  addEcho(out, seq, latency + D.distanceToLag(0.45, fs), 0.05); // desk / wall, static
  for (const [d, g] of echoes) addEcho(out, seq, latency + D.distanceToLag(d, fs), g);
  for (let i = 0; i < out.length; i++) out[i] += 0.002 * rand();
  return out;
}

const pre = 20, len = Math.round(D.distanceToLag(1.2, fs));
function profile(rec) {
  const corr = D.analyticXcorr(rec, chirp);
  const anchors = D.findAnchors(D.magnitude(corr.re, corr.im), count, period);
  return { anchors, avg: D.extractProfiles(corr, anchors, pre, len).avg };
}

const cal = profile(record(9000, []));
const cases = {
  paper: [[0.3, 0.02]],
  face: [[0.28, 0.008], [0.295, 0.012], [0.31, 0.01], [0.33, 0.007], [0.36, 0.004]],
  empty: [],
};
let ok = true;
for (const [name, echoes] of Object.entries(cases)) {
  const p = profile(record(9137, echoes)); // different latency than calibration
  const diff = D.subtractProfile(p.avg, cal.avg);
  const m = D.profileMetrics(D.magnitude(diff.re, diff.im), pre, fs, { rmin: 0.1, rmax: 0.8 });
  console.log(name.padEnd(6), 'anchor', p.anchors[0], 'peak', m.peakDistanceM.toFixed(3), 'm',
    'width', m.widthCm.toFixed(2), 'cm', 'peaks', m.peakCount, 'snr', m.snr.toFixed(1));
  if (name === 'paper' && (Math.abs(m.peakDistanceM - 0.3) > 0.01 || m.widthCm > 1.0)) ok = false;
  if (name === 'face' && m.widthCm < 1.5) ok = false;
}
const resp = D.frequencyResponse(record(9000, []), 9000, chirp, fs, f0, f1, 10);
console.log('response dB', resp.map((r) => r.db.toFixed(1)).join(' '));
console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
