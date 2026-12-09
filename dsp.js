// Signal processing for echo-liveness. No DOM access, so it also runs under Node for tests.
// Pipeline: chirp -> play/record -> analytic cross-correlation -> align on direct path ->
// complex range profile -> subtract calibration -> metrics.

const SPEED_OF_SOUND = 343; // m/s at ~20 C

function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

// In-place iterative radix-2 complex FFT. re/im are Float64Arrays of the same power-of-two length.
function fft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (2 * Math.PI / len) * (inverse ? 1 : -1);
    const wr = Math.cos(ang), wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

// Linear sweep f0 -> f1 over dur seconds, with raised-cosine tapers on both ends
// (taper = fraction of the chirp spent fading in plus fading out). Tapering lowers range sidelobes.
function makeChirp(fs, f0, f1, dur, taper = 0.2) {
  const n = Math.round(dur * fs);
  const s = new Float32Array(n);
  const k = (f1 - f0) / dur;
  const nt = Math.max(1, Math.round((taper * n) / 2));
  for (let i = 0; i < n; i++) {
    const t = i / fs;
    let w = 1;
    if (i < nt) w = 0.5 - 0.5 * Math.cos((Math.PI * i) / nt);
    else if (i >= n - nt) w = 0.5 - 0.5 * Math.cos((Math.PI * (n - 1 - i)) / nt);
    s[i] = w * Math.sin(2 * Math.PI * (f0 * t + 0.5 * k * t * t));
  }
  return s;
}

// `count` chirps, one every `period` samples, in a single buffer so the spacing is sample-exact.
function makeSequence(chirp, count, period) {
  const out = new Float32Array((count - 1) * period + chirp.length);
  for (let c = 0; c < count; c++) out.set(chirp, c * period);
  return out;
}

// Complex (analytic) cross-correlation of the recording with the chirp.
// corr[lag] is large where the chirp starts at sample `lag` of the recording.
// |corr| is the echo envelope; arg(corr) is the echo phase (used later for micro-motion).
function analyticXcorr(rec, chirp) {
  const N = nextPow2(rec.length + chirp.length);
  const xr = new Float64Array(N), xi = new Float64Array(N);
  const cr = new Float64Array(N), ci = new Float64Array(N);
  xr.set(rec);
  cr.set(chirp);
  fft(xr, xi, false);
  fft(cr, ci, false);
  const half = N >> 1;
  for (let k = 0; k < N; k++) {
    if (k > 0 && k < half) {
      // X * conj(C), doubled on positive frequencies, zero on negative -> analytic signal
      const yr = xr[k] * cr[k] + xi[k] * ci[k];
      const yi = xi[k] * cr[k] - xr[k] * ci[k];
      xr[k] = 2 * yr; xi[k] = 2 * yi;
    } else {
      xr[k] = 0; xi[k] = 0;
    }
  }
  fft(xr, xi, true);
  return { re: xr.subarray(0, rec.length), im: xi.subarray(0, rec.length) };
}

function magnitude(re, im) {
  const m = new Float64Array(re.length);
  for (let i = 0; i < re.length; i++) m[i] = Math.hypot(re[i], im[i]);
  return m;
}

// Find where each chirp's direct speaker->mic path landed in the recording.
// The direct path is the strongest arrival, and the chirps are exactly `period` apart,
// so pick the offset that maximises the summed envelope across all chirps, then refine each.
function findAnchors(mag, count, period, refine = 6) {
  const maxO = mag.length - (count - 1) * period - 1;
  let best = -1, bestO = 0;
  for (let o = 0; o <= maxO; o++) {
    let s = 0;
    for (let c = 0; c < count; c++) s += mag[o + c * period];
    if (s > best) { best = s; bestO = o; }
  }
  const anchors = [];
  for (let c = 0; c < count; c++) {
    const center = bestO + c * period;
    let a = center;
    for (let j = Math.max(0, center - refine); j <= Math.min(mag.length - 1, center + refine); j++) {
      if (mag[j] > mag[a]) a = j;
    }
    anchors.push(a);
  }
  return anchors;
}

// Cut a window around each direct-path peak and divide by the peak's complex value.
// That normalises out speaker gain and per-run phase jitter, so profiles from different runs
// (calibration vs measurement) can be subtracted. Returns the average plus each chirp's profile.
function extractProfiles(corr, anchors, pre, len) {
  const total = pre + len;
  const avgRe = new Float64Array(total), avgIm = new Float64Array(total);
  const perChirp = [];
  for (const a of anchors) {
    const rr = corr.re[a], ri = corr.im[a];
    const d = rr * rr + ri * ri || 1;
    const pr = new Float64Array(total), pi = new Float64Array(total);
    for (let j = 0; j < total; j++) {
      const idx = a - pre + j;
      if (idx < 0 || idx >= corr.re.length) continue;
      const xr = corr.re[idx], xi = corr.im[idx];
      // x / ref = x * conj(ref) / |ref|^2
      pr[j] = (xr * rr + xi * ri) / d;
      pi[j] = (xi * rr - xr * ri) / d;
    }
    perChirp.push({ re: pr, im: pi });
    for (let j = 0; j < total; j++) { avgRe[j] += pr[j]; avgIm[j] += pi[j]; }
  }
  for (let j = 0; j < total; j++) { avgRe[j] /= anchors.length; avgIm[j] /= anchors.length; }
  return { avg: { re: avgRe, im: avgIm }, perChirp };
}

function subtractProfile(a, b) {
  const re = new Float64Array(a.re.length), im = new Float64Array(a.re.length);
  for (let i = 0; i < re.length; i++) { re[i] = a.re[i] - b.re[i]; im[i] = a.im[i] - b.im[i]; }
  return { re, im };
}

// Lag (samples after the direct path) -> distance from the device in metres.
// The echo travels speaker->target->mic, the direct sound travels speaker->mic (spacing s),
// so the extra path is about 2d - s for a target that is far compared to s.
function lagToDistance(lag, fs, spacingM = 0) {
  return ((lag / fs) * SPEED_OF_SOUND + spacingM) / 2;
}

function distanceToLag(d, fs, spacingM = 0) {
  return ((2 * d - spacingM) / SPEED_OF_SOUND) * fs;
}

// Shape metrics of an echo-magnitude profile, restricted to [rmin, rmax] metres.
// widthCm: energy-weighted RMS width of the echo cluster around the strongest peak.
// peaks:   local maxima >= half the strongest peak, at least one resolution cell apart.
// snr:     strongest peak divided by the median level in the window.
function profileMetrics(mag, pre, fs, opts) {
  const { rmin, rmax, spacingM = 0, clusterM = 0.12, resolutionM = 0.01 } = opts;
  const i0 = Math.max(0, Math.ceil(pre + distanceToLag(rmin, fs, spacingM)));
  const i1 = Math.min(mag.length - 1, Math.floor(pre + distanceToLag(rmax, fs, spacingM)));
  if (i1 <= i0) return null;

  let ip = i0;
  for (let i = i0; i <= i1; i++) if (mag[i] > mag[ip]) ip = i;
  const peak = mag[ip];

  const sorted = Array.from(mag.subarray(i0, i1 + 1)).sort((x, y) => x - y);
  const median = sorted[Math.floor(sorted.length / 2)] || 1e-12;

  const clusterLag = distanceToLag(clusterM, fs, 0); // a width, so no spacing offset
  const c0 = Math.max(i0, Math.floor(ip - clusterLag));
  const c1 = Math.min(i1, Math.ceil(ip + clusterLag));
  const floor = 0.1 * peak * peak; // ignore cells below -10 dB of the peak power
  let w = 0, m1 = 0;
  for (let i = c0; i <= c1; i++) {
    const p = mag[i] * mag[i];
    if (p < floor) continue;
    w += p; m1 += p * i;
  }
  const centroid = w ? m1 / w : ip;
  let m2 = 0;
  for (let i = c0; i <= c1; i++) {
    const p = mag[i] * mag[i];
    if (p < floor) continue;
    m2 += p * (i - centroid) * (i - centroid);
  }
  const rmsLag = w ? Math.sqrt(m2 / w) : 0;
  const metresPerLag = SPEED_OF_SOUND / fs / 2;

  const minSep = Math.max(1, Math.round(resolutionM / metresPerLag));
  const peaks = [];
  for (let i = Math.max(i0, 1); i <= Math.min(i1, mag.length - 2); i++) {
    if (mag[i] >= 0.5 * peak && mag[i] >= mag[i - 1] && mag[i] > mag[i + 1]) {
      if (peaks.length && i - peaks[peaks.length - 1] < minSep) {
        if (mag[i] > mag[peaks[peaks.length - 1]]) peaks[peaks.length - 1] = i;
      } else peaks.push(i);
    }
  }

  return {
    peakIndex: ip,
    peakDistanceM: lagToDistance(ip - pre, fs, spacingM),
    peak,
    snr: peak / median,
    widthCm: rmsLag * metresPerLag * 100,
    peakCount: peaks.length,
    peakDistancesM: peaks.map((i) => lagToDistance(i - pre, fs, spacingM)),
  };
}

// Magnitude response of speaker+mic within the chirp band, from one recorded direct-path chirp.
// Returns [{f, db}] on a log-spaced grid, normalised so the best band is 0 dB.
function frequencyResponse(rec, anchor, chirp, fs, f0, f1, points = 80) {
  const len = chirp.length + 256;
  const N = nextPow2(len);
  const xr = new Float64Array(N), xi = new Float64Array(N);
  const cr = new Float64Array(N), ci = new Float64Array(N);
  xr.set(rec.subarray(anchor, Math.min(rec.length, anchor + len)));
  cr.set(chirp);
  fft(xr, xi, false);
  fft(cr, ci, false);
  const out = [];
  const lo = Math.log(f0), hi = Math.log(f1);
  for (let p = 0; p < points; p++) {
    const fa = Math.exp(lo + ((hi - lo) * p) / points);
    const fb = Math.exp(lo + ((hi - lo) * (p + 1)) / points);
    const ka = Math.max(1, Math.floor((fa * N) / fs)), kb = Math.min(N / 2 - 1, Math.ceil((fb * N) / fs));
    let num = 0, den = 0;
    for (let k = ka; k <= kb; k++) {
      num += xr[k] * xr[k] + xi[k] * xi[k];
      den += cr[k] * cr[k] + ci[k] * ci[k];
    }
    out.push({ f: Math.sqrt(fa * fb), db: den > 0 ? 10 * Math.log10(num / den + 1e-20) : -200 });
  }
  const top = Math.max(...out.map((o) => o.db));
  for (const o of out) o.db -= top;
  return out;
}

const DSP = {
  SPEED_OF_SOUND, nextPow2, fft, makeChirp, makeSequence, analyticXcorr, magnitude,
  findAnchors, extractProfiles, subtractProfile, lagToDistance, distanceToLag,
  profileMetrics, frequencyResponse,
};

if (typeof module !== 'undefined' && module.exports) module.exports = DSP;
else if (typeof window !== 'undefined') window.DSP = DSP;
