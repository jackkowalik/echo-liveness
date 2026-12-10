// UI and audio I/O for echo-liveness. All maths lives in dsp.js.
(() => {
  const $ = (id) => document.getElementById(id);

  // Runs inside the audio thread; forwards raw mic samples to the page.
  const WORKLET_SRC = `
    class Recorder extends AudioWorkletProcessor {
      process(inputs) {
        const ch = inputs[0] && inputs[0][0];
        if (ch) this.port.postMessage(ch.slice(0));
        return true;
      }
    }
    registerProcessor('recorder', Recorder);
  `;

  const PRE = 20; // samples kept before the direct-path peak
  const state = {
    ctx: null, stream: null, recording: false, chunks: [],
    cal: null, last: null, live: false, busy: false, runs: 0,
    wfRunningMax: 0,
  };

  function params() {
    const num = (id) => parseFloat($(id).value);
    const fs = state.ctx ? state.ctx.sampleRate : 48000;
    const f1 = Math.min(num('f1'), fs / 2 - 200);
    return {
      fs,
      f0: num('f0'),
      f1,
      dur: num('dur') / 1000,
      count: Math.max(1, Math.round(num('count'))),
      period: Math.round((num('period') / 1000) * fs),
      vol: Math.min(1, Math.max(0, num('vol'))),
      spacingM: num('spacing') / 100,
      rmin: num('rmin') / 100,
      rmax: num('rmax') / 100,
      thr: num('thr'),
      minSnr: num('minSnr'),
      speaker: $('speaker').value,
    };
  }
  // Anything that changes the transmitted signal or its level invalidates calibration.
  const calKey = (p) => [p.fs, p.f0, p.f1, p.dur, p.vol, p.speaker].join('|');

  // ---------- upload to the dev server (server.py); silently off on GitHub Pages ----------

  state.uploadOn = false;
  fetch('api/ping', { cache: 'no-store' })
    .then((r) => r.ok && r.json())
    .then((j) => {
      if (j && j.ok) {
        state.uploadOn = true;
        $('uploadNote').textContent = 'Connected to dev server: every Calibrate, Measure and Hold is saved on the PC.';
      }
    })
    .catch(() => {});

  function f32b64(arr) {
    const b = new Uint8Array(Float32Array.from(arr).buffer);
    let s = '';
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(s);
  }

  function buildPayload(kind, p, r, a) {
    return {
      kind,
      created: new Date().toISOString(),
      label: $('label').value,
      userAgent: navigator.userAgent,
      micSettings: state.stream.getAudioTracks()[0].getSettings(),
      encoding: 'arrays are base64 little-endian float32',
      params: p,
      call: a ? a.call : null,
      metrics: a ? a.m : null,
      count: r.anchors.length,
      anchors: r.anchors,
      pre: PRE,
      peakSample: r.peakSample,
      profileRe: f32b64(r.avg.re),
      profileIm: f32b64(r.avg.im),
      calibrationRe: state.cal ? f32b64(state.cal.avg.re) : null,
      calibrationIm: state.cal ? f32b64(state.cal.avg.im) : null,
      recording: f32b64(r.rec),
      // chirp k left the speaker at playStartPerfMs + k * period / fs * 1000 (+ fixed output latency)
      playStartPerfMs: r.playStartPerfMs,
      outputLatency: state.ctx.outputLatency ?? null,
      baseLatency: state.ctx.baseLatency ?? null,
      camera: r.camera
        ? { columns: CAM_COLUMNS, rows: r.camera.map((row) => row.map((v) => (v == null ? null : +(+v).toFixed(5)))) }
        : null,
      motion: r.motion
        ? { columns: MOTION_COLUMNS, rows: r.motion.map((row) => row.map((v) => (v == null ? null : +(+v).toFixed(5)))) }
        : null,
    };
  }

  async function upload(payload) {
    if (!state.uploadOn) return '';
    try {
      const res = await fetch('api/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const j = await res.json();
      return j.saved ? ` Saved ${j.saved}.` : ' Upload failed.';
    } catch (e) {
      return ' Upload failed: ' + e.message;
    }
  }

  const setStatus = (msg) => { $('status').textContent = msg; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function enableMic() {
    if (state.ctx) return;
    if (!window.isSecureContext) {
      setStatus('Mic needs HTTPS or localhost. Open this page over https:// or from localhost.');
      return;
    }
    try {
      state.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          sampleRate: 48000,
          channelCount: 1,
        },
      });
    } catch (e) {
      setStatus('Mic permission failed: ' + e.message);
      return;
    }

    const AC = window.AudioContext || window.webkitAudioContext;
    let src;
    // Ask for 48 kHz; some browsers (Firefox) refuse to mix a mic at a different rate, so fall back.
    for (const opts of [{ sampleRate: 48000, latencyHint: 'interactive' }, { latencyHint: 'interactive' }]) {
      try {
        state.ctx = new AC(opts);
        await state.ctx.resume();
        src = state.ctx.createMediaStreamSource(state.stream);
        break;
      } catch (e) {
        if (state.ctx) state.ctx.close();
        state.ctx = null;
      }
    }
    if (!state.ctx) { setStatus('Could not start Web Audio with this mic.'); return; }

    const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
    await state.ctx.audioWorklet.addModule(url);
    const node = new AudioWorkletNode(state.ctx, 'recorder', {
      numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit',
    });
    node.port.onmessage = (e) => { if (state.recording) state.chunks.push(e.data); };
    const mute = state.ctx.createGain();
    mute.gain.value = 0; // keeps the node pulled by the graph without playing the mic back
    src.connect(node).connect(mute).connect(state.ctx.destination);

    const s = state.stream.getAudioTracks()[0].getSettings();
    const lines = [
      `AudioContext sample rate: ${state.ctx.sampleRate} Hz (max sweep ${state.ctx.sampleRate / 2} Hz)`,
      `echoCancellation: ${s.echoCancellation}`,
      `noiseSuppression: ${s.noiseSuppression}`,
      `autoGainControl: ${s.autoGainControl}`,
      `track sampleRate: ${s.sampleRate ?? 'not reported'}`,
      `channelCount: ${s.channelCount ?? 'not reported'}`,
      `device: ${state.stream.getAudioTracks()[0].label || 'unknown'}`,
    ];
    const bad = [s.echoCancellation, s.noiseSuppression, s.autoGainControl].some((v) => v === true);
    if (bad) lines.push('', 'WARNING: some processing is still on. Results will be poor.');
    $('micInfo').textContent = lines.join('\n');

    $('btnMic').disabled = true;
    $('btnCal').disabled = false;
    $('btnMeasure').disabled = false;
    $('btnLive').disabled = false;
    $('btnHold').disabled = false;
    $('btnCheck').disabled = false;
    setStatus('Mic on. Clear the space in front of the device, then calibrate.');
  }

  // Play the chirp sequence once and return everything the mic heard meanwhile.
  async function playAndRecord(seq, vol, lead = 0.25, tail = 0.25) {
    const ctx = state.ctx;
    // Phones with stereo speakers play mono through both, which gives two direct paths.
    // 'left' / 'right' puts the chirp in one channel only so one speaker plays it.
    // `seq` is either one Float32Array, or {L, R} for alternate mode (one chirp per speaker in turn).
    const spk = $('speaker').value;
    let buf;
    if (seq.L) {
      buf = ctx.createBuffer(2, seq.L.length, ctx.sampleRate);
      buf.copyToChannel(seq.L, 0);
      buf.copyToChannel(seq.R, 1);
      seq = seq.L;
    } else {
      buf = ctx.createBuffer(spk === 'both' ? 1 : 2, seq.length, ctx.sampleRate);
      buf.copyToChannel(seq, spk === 'right' ? 1 : 0);
    }
    const node = ctx.createBufferSource();
    node.buffer = buf;
    const g = ctx.createGain();
    g.gain.value = vol;
    node.connect(g).connect(ctx.destination);

    state.chunks = [];
    state.recording = true;
    const startCtx = ctx.currentTime + lead;
    node.start(startCtx);
    // map the audio clock to performance.now() so motion-sensor samples can be lined up with chirps
    const ts = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null;
    const playStartPerfMs = ts && ts.performanceTime
      ? ts.performanceTime + (startCtx - ts.contextTime) * 1000
      : performance.now() + lead * 1000;
    await sleep((lead + seq.length / ctx.sampleRate + tail) * 1000);
    state.recording = false;

    const total = state.chunks.reduce((n, c) => n + c.length, 0);
    const rec = new Float32Array(total);
    let o = 0;
    for (const c of state.chunks) { rec.set(c, o); o += c.length; }
    return { rec, playStartPerfMs };
  }

  // ---------- motion sensors (gyroscope, accelerometer, orientation) ----------

  state.motionOn = false;
  state.motionRec = null; // array of samples while a Hold is recording
  state.orient = { alpha: null, beta: null, gamma: null };

  async function enableMotion() {
    if (state.motionOn) return;
    try {
      if (typeof DeviceMotionEvent !== 'undefined' && DeviceMotionEvent.requestPermission) {
        const r = await DeviceMotionEvent.requestPermission(); // iOS: must come from a tap
        if (r !== 'granted') { setStatus('Motion permission denied.'); return; }
        if (DeviceOrientationEvent.requestPermission) await DeviceOrientationEvent.requestPermission();
      }
    } catch (e) {
      setStatus('Motion permission failed: ' + e.message);
      return;
    }
    window.addEventListener('deviceorientation', (e) => {
      state.orient = { alpha: e.alpha, beta: e.beta, gamma: e.gamma };
    });
    let count = 0;
    const t0 = performance.now();
    window.addEventListener('devicemotion', (e) => {
      count++;
      if (!state.motionRec) return;
      const a = e.acceleration || {}, g = e.accelerationIncludingGravity || {}, r = e.rotationRate || {};
      const o = state.orient;
      state.motionRec.push([
        performance.now(), a.x, a.y, a.z, g.x, g.y, g.z, r.alpha, r.beta, r.gamma, o.alpha, o.beta, o.gamma,
      ]);
    });
    state.motionOn = true;
    $('btnMotion').disabled = true;
    setTimeout(() => {
      const hz = count / ((performance.now() - t0) / 1000);
      $('btnMotion').textContent = hz > 1 ? `Motion on (${hz.toFixed(0)} Hz)` : 'Motion: no data';
      if (hz <= 1) setStatus('No motion data. This device or browser may not have the sensors.');
    }, 1500);
  }

  // ---------- camera: MediaPipe face landmarks (research only) ----------
  // Logs a few rigid face points per frame on the same clock (performance.now) as the chirps and
  // the accelerometer, so face motion seen by the camera can be compared offline with echo motion.
  const MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
  const MP_MODEL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
  // outer eye corners, nose bridge, nose tip, chin, forehead, face edges, mouth corners
  const CAM_POINTS = [33, 263, 168, 1, 152, 10, 234, 454, 61, 291];
  const CAM_COLUMNS = ['tMs', 'captureMs', 'faces', 'w', 'h', ...CAM_POINTS.flatMap((i) => [`x${i}`, `y${i}`, `z${i}`])];
  state.camOn = false;
  state.camRec = null;

  async function enableCamera() {
    if (state.camOn) return;
    const btn = $('btnCam');
    btn.disabled = true;
    try {
      btn.textContent = 'Camera: starting...';
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
      });
      const v = $('camVideo');
      v.srcObject = stream;
      v.hidden = false;
      await v.play();
      btn.textContent = 'Camera: loading face model...';
      const { FilesetResolver, FaceLandmarker } = await import(`${MP}/vision_bundle.mjs`);
      const files = await FilesetResolver.forVisionTasks(`${MP}/wasm`);
      const make = (delegate) => FaceLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: MP_MODEL, delegate }, runningMode: 'VIDEO', numFaces: 1,
      });
      let lm;
      try { lm = await make('GPU'); } catch (e) { lm = await make('CPU'); }
      state.camOn = true;
      let frames = 0, seen = 0;
      const t0 = performance.now();
      const onFrame = (now, meta) => {
        const t = performance.now();
        let res = null;
        try { res = lm.detectForVideo(v, t); } catch (e) { /* skip frame */ }
        frames++;
        const pts = res && res.faceLandmarks && res.faceLandmarks[0];
        if (pts) seen++;
        if (state.camRec) {
          const row = [t, meta && meta.captureTime != null ? meta.captureTime : null, pts ? 1 : 0, v.videoWidth, v.videoHeight];
          for (const i of CAM_POINTS) row.push(pts ? pts[i].x : null, pts ? pts[i].y : null, pts ? pts[i].z : null);
          state.camRec.push(row);
        }
        if (frames % 15 === 0) {
          const fps = frames / ((performance.now() - t0) / 1000);
          btn.textContent = `Camera on (${fps.toFixed(0)} fps, face ${pts ? 'seen' : 'not seen'})`;
        }
        v.requestVideoFrameCallback(onFrame);
      };
      if (!v.requestVideoFrameCallback) throw new Error('requestVideoFrameCallback not supported');
      v.requestVideoFrameCallback(onFrame);
    } catch (e) {
      btn.textContent = 'Camera failed';
      btn.disabled = false;
      setStatus('Camera failed: ' + e.message);
    }
  }

  const MOTION_COLUMNS = ['tMs', 'accX', 'accY', 'accZ', 'accGX', 'accGY', 'accGZ',
    'rotAlpha', 'rotBeta', 'rotGamma', 'orientAlpha', 'orientBeta', 'orientGamma'];

  async function runOnce(p, count, lead, tail) {
    const chirp = DSP.makeChirp(p.fs, p.f0, p.f1, p.dur);
    const alt = p.speaker === 'alt';
    if (alt && count % 2) count++; // keep L/R pairs complete
    const seq = DSP.makeSequence(chirp, count, p.period);
    let play = seq;
    if (alt) {
      // even chirps on the left (bottom) speaker, odd chirps on the right (top earpiece)
      const L = new Float32Array(seq.length), R = new Float32Array(seq.length);
      for (let c = 0; c < count; c++) (c % 2 ? R : L).set(chirp, c * p.period);
      play = { L, R };
    }
    const { rec, playStartPerfMs } = await playAndRecord(play, p.vol, lead, tail);
    if (rec.length < seq.length) throw new Error('Recording came back short; is the mic muted?');

    let peakSample = 0;
    for (let i = 0; i < rec.length; i++) peakSample = Math.max(peakSample, Math.abs(rec[i]));

    const corr = DSP.analyticXcorr(rec, chirp);
    let anchors = DSP.findAnchors(DSP.magnitude(corr.re, corr.im), count, p.period);
    if (alt) {
      // the earpiece's direct path is weak and messy, so time its chirps from the bottom-speaker
      // chirp before it (same buffer, so the spacing is exact)
      anchors = anchors.map((a, c) => (c % 2 ? anchors[c - 1] + p.period : a));
    }
    const len = Math.ceil(DSP.distanceToLag(Math.max(p.rmax, 0.3) + 0.3, p.fs, p.spacingM)) + 1;
    // on-screen profile uses the bottom speaker only in alternate mode; the upload has everything
    const shown = alt ? anchors.filter((_, c) => c % 2 === 0) : anchors;
    const { avg, perChirp } = DSP.extractProfiles(corr, shown, PRE, len);
    const snr = DSP.echoSnr(corr, shown, perChirp, { fs: state.ctx.sampleRate, pre: PRE });
    return { chirp, rec, anchors, avg, perChirp, peakSample, playStartPerfMs, alternate: alt, snr };
  }

  async function calibrate() {
    if (state.busy) return;
    state.busy = true;
    setStatus('Calibrating... keep the space in front clear.');
    try {
      const p = params();
      const r = await runOnce(p, p.count);
      state.cal = { key: calKey(p), avg: r.avg };
      const resp = DSP.frequencyResponse(r.rec, r.anchors[0], r.chirp, p.fs, p.f0, p.f1);
      drawResponse(resp, p);
      const clip = r.peakSample > 0.98 ? ' The mic clipped; lower the volume and calibrate again.' : '';
      const quiet = r.peakSample < 0.01 ? ' The mic barely heard the chirp; raise the volume.' : '';
      drawProfile(r.avg, null, p, null);
      const up = await upload(buildPayload('cal', p, r, null));
      setStatus('Calibrated. Now hold paper or your face in front and press Measure.' + clip + quiet + up);
    } catch (e) {
      setStatus('Calibration failed: ' + e.message);
    }
    state.busy = false;
  }

  function analyse(r, p) {
    const hasCal = state.cal && state.cal.key === calKey(p);
    const diff = hasCal ? DSP.subtractProfile(r.avg, state.cal.avg) : r.avg;
    const mag = DSP.magnitude(diff.re, diff.im);
    const m = DSP.profileMetrics(mag, PRE, p.fs, {
      rmin: p.rmin, rmax: p.rmax, spacingM: p.spacingM,
      resolutionM: DSP.SPEED_OF_SOUND / (2 * (p.f1 - p.f0)),
    });
    let call = 'none', text, cls;
    if (!m || m.snr < p.minSnr) {
      call = 'none'; cls = 'warn'; text = 'No clear echo in range';
    } else if (m.widthCm > p.thr) {
      call = 'spread'; cls = 'good'; text = 'Spread echo: depth, face-like';
    } else {
      call = 'flat'; cls = 'bad'; text = 'Sharp echo: flat surface';
    }
    return { hasCal, diff, mag, m, call, cls, text };
  }

  function showVerdict(a) {
    const v = $('verdict');
    v.className = 'verdict ' + a.cls;
    $('verdictText').textContent = a.text;
    const m = a.m;
    $('verdictDetail').textContent = m
      ? `peak ${(m.peakDistanceM * 100).toFixed(1)} cm, width ${m.widthCm.toFixed(2)} cm, ` +
        `${m.peakCount} peak(s), SNR ${m.snr.toFixed(1)}` + (a.hasCal ? '' : ' (no calibration, direct sound not removed)')
      : '';
  }

  async function measure() {
    if (state.busy) return;
    state.busy = true;
    setStatus('Measuring...');
    try {
      const p = params();
      const r = await runOnce(p, p.count);
      const a = analyse(r, p);
      showVerdict(a);
      drawProfile(r.avg, a.mag, p, a.m);
      logRow(a);
      state.last = buildPayload('measure', p, r, a);
      $('btnSave').disabled = false;
      const up = await upload(state.last);
      setStatus((a.hasCal ? 'Done.' : 'Done, but calibrate first for a meaningful result.') + up);
    } catch (e) {
      setStatus('Measurement failed: ' + e.message);
    }
    state.busy = false;
  }

  // A continuous chirp train (about 20 per second) for micro-motion analysed offline.
  // The spacing grows with the chirp length so chirps never overlap.
  // `post(r, p)` may return extra fields to save with the upload (e.g. the liveness decision).
  // With opts.background the upload isn't awaited, so the caller can show its result straight away.
  async function recordHold(secs, extra, post, opts = {}) {
    const base = params();
    const periodS = Math.max(0.05, base.dur + 0.03);
    const p = { ...base, period: Math.round(periodS * base.fs), count: Math.round(secs / periodS) };
    state.motionRec = state.motionOn ? [] : null;
    state.camRec = state.camOn ? [] : null;
    let r;
    try {
      r = await runOnce(p, p.count);
    } finally {
      r && (r.motion = state.motionRec);
      r && (r.camera = state.camRec);
      state.motionRec = null;
      state.camRec = null;
    }
    const a = analyse(r, p);
    showVerdict(a);
    drawProfile(r.avg, a.mag, p, a.m);
    logRow(a);
    state.lastRun = { r, p };
    state.last = { ...buildPayload('hold', p, r, a), ...(extra || {}), ...((post && post(r, p)) || {}) };
    $('btnSave').disabled = false;
    let mot = r.motion ? ` Motion samples: ${r.motion.length}.` : ' No motion data.';
    if (r.camera) mot += ` Camera frames: ${r.camera.length} (face in ${r.camera.filter((x) => x[2]).length}).`;
    if (opts.background) {
      upload(state.last).then((up) => up && setStatus('Check saved.' + mot + up));
      return mot;
    }
    return mot + (await upload(state.last));
  }

  async function hold() {
    if (state.busy) return;
    state.busy = true;
    setStatus('Recording 10 s. Hold still and breathe normally.');
    try {
      setStatus('Hold done.' + (await recordHold(10)));
    } catch (e) {
      setStatus('Hold failed: ' + e.message);
    }
    state.busy = false;
  }

  // ---------- liveness check: movement challenge + motion sensors ----------
  // The user moves their head toward the phone and back. A real face makes the echo move in a way
  // the phone's own motion (accelerometer) can't explain. A video on a screen barely moves the echo,
  // and waving the phone at a screen moves it in step with the accelerometer.

  // rows: [{ok, label, value}] shown as a small pass/fail readout under the result
  function showCheck(cls, title, text, rows) {
    $('checkCard').className = 'result ' + cls;
    $('checkTitle').textContent = title;
    $('checkText').textContent = text || '';
    const ul = $('checkRows');
    ul.textContent = '';
    for (const r of rows || []) {
      const li = document.createElement('li');
      li.className = r.ok ? 'ok' : 'fail';
      const mark = document.createElement('span');
      mark.className = 'mark';
      mark.textContent = r.ok ? '✓' : '✗';
      const lab = document.createElement('span');
      lab.textContent = r.label;
      const val = document.createElement('span');
      val.className = 'val';
      val.textContent = r.value;
      li.append(mark, lab, val);
      ul.appendChild(li);
    }
  }

  async function start() {
    $('btnStart').disabled = true;
    $('mainStatus').textContent = 'Asking for access...';
    await enableMotion(); // first, so iOS still sees it as part of the tap
    await enableMic();
    if (!state.ctx) {
      $('btnStart').disabled = false;
      $('mainStatus').textContent = $('status').textContent || 'Microphone access failed.';
      return;
    }
    $('btnStart').textContent = 'Ready';
    $('mainStatus').textContent = state.motionOn
      ? 'Ready. Tap Run check.'
      : 'Microphone on, but no motion access. The check needs a phone with motion sensors.';
  }

  async function livenessCheck() {
    if (state.busy) return;
    if (!state.ctx) { $('mainStatus').textContent = 'Tap Start first.'; return; }
    if (!state.motionOn) { $('mainStatus').textContent = 'The check needs motion access. Tap Start again or allow motion in settings.'; return; }
    state.busy = true;
    $('btnCheck').disabled = true;
    try {
      for (let s = 3; s > 0; s--) {
        showCheck('busy', `Starting in ${s}`,
          'Phone still, about a foot from your face. When it starts, move your head toward the phone and back, 2-3 times.');
        await sleep(1000);
      }
      showCheck('busy', 'Move your head toward the phone and back', 'Keep the phone still.');
      const label = $('label').value;
      $('label').value = label || 'check';
      const A = parseFloat($('chkIndep').value), B = parseFloat($('chkExpl').value) / 100;
      const Dmin = parseFloat($('chkDist').value);
      const Smin = parseFloat($('chkSnr').value);
      let m = null, snr = null;
      showCheck('busy', 'Analysing...', '');
      const msg = await recordHold(6, { target: 'check' }, (r, p) => {
        if (!r.motion || r.motion.length < 50) return { check: { error: 'no motion data' } };
        m = DSP.movementFeatures(r.perChirp, {
          fs: p.fs, period: p.speaker === 'alt' ? 2 * p.period : p.period, f0: p.f0, f1: p.f1, pre: PRE,
          motion: r.motion, playStartPerfMs: r.playStartPerfMs,
        });
        snr = r.snr;
        return { check: { indep: m.indep, explained: m.explained, movingAtM: m.movingAtM, A, B, Dmin, Smin,
          snrDb: snr.snrDb, floorDb: snr.floorDb,
          live: snr.snrDb >= Smin && m.indep > A && m.explained < B && m.movingAtM * 100 >= Dmin } };
      }, { background: true });
      $('label').value = label;
      if (!m) throw new Error('No motion sensor data was recorded. The check needs a phone with motion sensors.');
      const okMove = m.indep > A, okPhone = m.explained < B, okDist = m.movingAtM * 100 >= Dmin;
      const rows = [
        { ok: okMove, label: 'Something moved on its own', value: `score ${m.indep.toFixed(0)} (needs > ${A})` },
        { ok: okPhone, label: 'Not explained by phone motion', value: `${(m.explained * 100).toFixed(0)}% (needs < ${(B * 100).toFixed(0)}%)` },
        { ok: okDist, label: 'At face distance', value: `${(m.movingAtM * 100).toFixed(0)} cm (needs ≥ ${Dmin})` },
      ];
      const okSnr = snr.snrDb >= Smin;
      rows.unshift({ ok: okSnr, label: 'Clear echo above the noise', value: `${snr.snrDb.toFixed(0)} dB (needs ≥ ${Smin})` });
      if (!okSnr) {
        showCheck('warn', 'Too noisy', 'Background noise is drowning out the echo, so movement can\'t be measured. Try somewhere quieter.', rows);
      } else if (!okMove) {
        showCheck('bad', 'Not live', 'Nothing in front moved on its own. A screen or a still photo looks like this. If you are real, move your head a bit more.', rows);
      } else if (!okPhone) {
        showCheck('bad', 'Not live', 'The echo moved the way the phone moved. Keep the phone still and move your head instead.', rows);
      } else if (!okDist) {
        showCheck('bad', 'Not live', 'The moving object is too close to be a face. Paper only echoes back strongly when held close. If you are real, hold the phone at selfie distance.', rows);
      } else {
        showCheck('good', 'Live', 'Something at face distance moved on its own, independently of the phone.', rows);
      }
      drawMovement(m);
      setStatus('Check done.' + msg);
    } catch (e) {
      showCheck('warn', 'Check failed', e.message);
    }
    $('btnCheck').disabled = false;
    state.busy = false;
  }

  function drawMovement(m) {
    const { g, w, h } = fitCanvas($('cvMovement'));
    g.clearRect(0, 0, w, h);
    const n = m.ve.length;
    let ymax = 1;
    for (let i = 0; i < n; i++) ymax = Math.max(ymax, Math.abs(m.ve[i]), Math.abs(m.vPhone[i]));
    const X = (i) => 8 + (i / Math.max(1, n - 1)) * (w - 16);
    const Y = (v) => h / 2 - (v / ymax) * (h / 2 - 14);
    g.strokeStyle = css('--line'); g.lineWidth = 1;
    g.beginPath(); g.moveTo(8, h / 2); g.lineTo(w - 8, h / 2); g.stroke();
    const line = (arr, color, lw) => {
      g.strokeStyle = color; g.lineWidth = lw; g.beginPath();
      for (let i = 0; i < n; i++) (i ? g.lineTo(X(i), Y(arr[i])) : g.moveTo(X(i), Y(arr[i])));
      g.stroke();
    };
    line(m.vPhone, css('--muted'), 1.5);
    line(m.ve, css('--accent'), 2);
    g.font = '12px system-ui';
    g.fillStyle = css('--accent'); g.fillText('echo movement', 10, 14);
    g.fillStyle = css('--muted'); g.fillText('part explained by phone motion', 110, 14);
    g.fillText(`${(n / m.prf).toFixed(1)} s, +-${ymax.toFixed(0)} mm/s`, w - 120, h - 4);
  }

  // ---------- dataset session: guided, repeated recordings in round-robin order ----------
  // Rounds cycle through every target so slow drift (room noise, battery, grip) doesn't line up with one class.

  const session = { running: false, waiter: null };

  // What to do for each known target; shown in the prompt while it records.
  const HOW = {
    'face-move': 'Phone still, about a foot from your face. Move your HEAD toward the phone and back, slowly, 2-3 times.',
    'screen-move': 'Phone still, aimed at the screen. Video of your face moving plays on the screen.',
    'face-still': 'Phone still, face about 12 in away, hold still.',
    'phone-move-screen': 'Aim at the screen (video playing) and move the PHONE toward it and back, 2-3 times.',
    'paper-move': 'Phone still. Move the PAPER toward the phone and back, 2-3 times.',
    'keys': 'Phone still, face OUT of the way. Jingle KEYS about 10 in in front of the phone the whole time.',
    'keys-far': 'Phone still, face out of the way. Jingle KEYS about 3 ft away or behind the phone.',
    'device-move': 'Phone still. Hold another PHONE, TABLET or LAPTOP showing your face about a foot away and move IT toward the phone and back, 2-3 times.',
    'hand': 'Phone still, face out of the way. Move your HAND toward the phone and back, 2-3 times.',
  };
  const how = (t) => (HOW[t] ? ' ' + HOW[t] : '');

  function waitForContinue() {
    $('btnContinue').disabled = false;
    return new Promise((res) => { session.waiter = res; });
  }

  async function countdown(secs, msg) {
    for (let s = secs; s > 0; s--) {
      if (!session.running) return;
      $('sessionPrompt').textContent = `${msg} in ${s}...`;
      await sleep(1000);
    }
  }

  async function runSession() {
    if (state.busy || session.running) return;
    if (!state.ctx) { setStatus('Enable the mic first.'); return; }
    const targets = $('sTargets').value.split(',').map((s) => s.trim()).filter(Boolean);
    const reps = Math.max(1, parseInt($('sReps').value, 10));
    const rounds = Math.max(1, parseInt($('sRounds').value, 10));
    const secs = Math.max(2, parseFloat($('sSecs').value));
    const sessionId = new Date().toISOString().replace(/[:.]/g, '-');
    session.running = true;
    state.busy = true;
    $('btnSession').disabled = true;
    $('btnStopSession').disabled = false;
    if (!state.motionOn) setStatus('Tip: Enable motion so sensor data is recorded too.');
    let done = 0;
    const total = targets.length * reps * rounds;
    try {
      outer: for (let round = 1; round <= rounds; round++) {
        for (const target of targets) {
          $('sessionPrompt').textContent =
            `Round ${round}/${rounds}. Next: ${target.toUpperCase()}.${how(target)} Tap Continue when ready.`;
          await waitForContinue();
          if (!session.running) break outer;
          for (let rep = 1; rep <= reps; rep++) {
            await countdown(rep === 1 ? 3 : 2, `${target} ${rep}/${reps}`);
            if (!session.running) break outer;
            $('sessionPrompt').textContent = `Recording ${target} ${rep}/${reps}...${how(target) || ' hold still'}`;
            $('label').value = target;
            const msg = await recordHold(secs, { sessionId, target, round, rep });
            done++;
            setStatus(`${done}/${total} saved.${msg}`);
          }
        }
      }
      $('sessionPrompt').textContent = session.running ? `Session finished: ${done} recordings.` : `Stopped after ${done}.`;
    } catch (e) {
      $('sessionPrompt').textContent = 'Session error: ' + e.message;
    }
    session.running = false;
    state.busy = false;
    $('btnSession').disabled = false;
    $('btnStopSession').disabled = true;
    $('btnContinue').disabled = true;
  }

  async function toggleLive() {
    state.live = !state.live;
    $('btnLive').classList.toggle('on', state.live);
    $('btnLive').textContent = state.live ? 'Stop live' : 'Live';
    if (!state.live) return;
    while (state.busy) await sleep(50);
    setStatus('Live: move the paper or your head and watch the peak move.');
    while (state.live) {
      state.busy = true;
      try {
        const p = params();
        const r = await runOnce(p, Math.min(3, p.count), 0.1, 0.12);
        const a = analyse(r, p);
        showVerdict(a);
        drawProfile(r.avg, a.mag, p, a.m);
        drawWaterfallRow(a.mag, p);
      } catch (e) {
        setStatus('Live error: ' + e.message);
        state.live = false;
      }
      state.busy = false;
    }
    $('btnLive').classList.remove('on');
    $('btnLive').textContent = 'Live';
  }

  function logRow(a) {
    state.runs++;
    const m = a.m;
    const tr = document.createElement('tr');
    const cells = [
      state.runs, $('label').value || '-',
      m ? (m.peakDistanceM * 100).toFixed(1) : '-',
      m ? m.widthCm.toFixed(2) : '-',
      m ? m.peakCount : '-',
      m ? m.snr.toFixed(1) : '-',
      a.call,
    ];
    for (const c of cells) {
      const td = document.createElement('td');
      td.textContent = c;
      tr.appendChild(td);
    }
    $('log').tBodies[0].prepend(tr);
  }

  function saveJson() {
    if (!state.last) return;
    const L = state.last;
    const blob = new Blob([JSON.stringify(L)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `echo-${(L.label || 'run').replace(/\W+/g, '_')}-${Date.now()}.json`;
    a.click();
  }

  // ---------- drawing ----------

  function fitCanvas(cv) {
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth, h = cv.clientHeight || cv.height;
    if (cv.width !== Math.round(w * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { g, w, h };
  }

  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  // x axis: distance in cm from rmin-ish to rmax+; grey = raw profile, teal = after calibration.
  function drawProfile(raw, mag, p, m) {
    const { g, w, h } = fitCanvas($('cvProfile'));
    g.clearRect(0, 0, w, h);
    const padL = 8, padB = 18, padT = 8;
    const xMin = 0, xMax = Math.max(p.rmax, 0.3) * 100 + 10;
    const n = raw.re.length;
    const dist = (j) => DSP.lagToDistance(j - PRE, p.fs, p.spacingM) * 100;
    const X = (cm) => padL + ((cm - xMin) / (xMax - xMin)) * (w - 2 * padL);

    const rawMag = DSP.magnitude(raw.re, raw.im);
    const iMin = Math.ceil(PRE + DSP.distanceToLag(p.rmin, p.fs, p.spacingM));
    let yMax = 1e-9;
    const src = mag || rawMag;
    for (let j = Math.max(0, iMin); j < n; j++) if (dist(j) <= xMax) yMax = Math.max(yMax, src[j]);
    const Y = (v) => h - padB - Math.min(1, v / yMax) * (h - padB - padT);

    g.strokeStyle = css('--line');
    g.fillStyle = css('--muted');
    g.font = '11px system-ui';
    g.lineWidth = 1;
    for (let cm = 0; cm <= xMax; cm += 10) {
      g.beginPath(); g.moveTo(X(cm), padT); g.lineTo(X(cm), h - padB); g.stroke();
      g.fillText(cm + '', X(cm) + 2, h - 5);
    }
    // range window
    g.fillStyle = 'rgba(79,209,197,0.06)';
    g.fillRect(X(p.rmin * 100), padT, X(p.rmax * 100) - X(p.rmin * 100), h - padB - padT);

    const line = (arr, color, width) => {
      g.strokeStyle = color; g.lineWidth = width; g.beginPath();
      let started = false;
      for (let j = 0; j < n; j++) {
        const d = dist(j);
        if (d < xMin || d > xMax) continue;
        if (!started) { g.moveTo(X(d), Y(arr[j])); started = true; } else g.lineTo(X(d), Y(arr[j]));
      }
      g.stroke();
    };
    if (mag) line(rawMag, css('--raw'), 1);
    line(src, css('--accent'), 1.6);

    // the "dots": one per resolution cell, sized by echo strength
    if (mag) {
      g.fillStyle = css('--accent');
      for (let j = iMin; j < n; j++) {
        const d = dist(j);
        if (d > xMax) break;
        const r = 1 + 3 * Math.min(1, mag[j] / yMax);
        if (mag[j] / yMax > 0.15) { g.beginPath(); g.arc(X(d), Y(mag[j]), r, 0, 7); g.fill(); }
      }
    }
    if (m) {
      g.strokeStyle = '#fff'; g.setLineDash([3, 3]);
      g.beginPath(); g.moveTo(X(m.peakDistanceM * 100), padT); g.lineTo(X(m.peakDistanceM * 100), h - padB); g.stroke();
      g.setLineDash([]);
    }
    g.fillStyle = css('--muted');
    g.fillText('cm', w - 20, h - 5);
  }

  const WF_ROWS = 120;
  let wfCanvas = null;
  function drawWaterfallRow(mag, p) {
    const xMax = Math.max(p.rmax, 0.3) * 100 + 10;
    const n = Math.min(mag.length, Math.ceil(PRE + DSP.distanceToLag(xMax / 100, p.fs, p.spacingM)));
    if (!wfCanvas || wfCanvas.width !== n) {
      wfCanvas = document.createElement('canvas');
      wfCanvas.width = n; wfCanvas.height = WF_ROWS;
      state.wfRunningMax = 0;
    }
    const wg = wfCanvas.getContext('2d');
    wg.drawImage(wfCanvas, 0, 1); // scroll down one row
    const iMin = Math.ceil(PRE + DSP.distanceToLag(p.rmin, p.fs, p.spacingM));
    let frameMax = 1e-9;
    for (let j = iMin; j < n; j++) frameMax = Math.max(frameMax, mag[j]);
    state.wfRunningMax = Math.max(frameMax, state.wfRunningMax * 0.97);
    const row = wg.createImageData(n, 1);
    for (let j = 0; j < n; j++) {
      const v = j < iMin ? 0 : Math.min(1, mag[j] / state.wfRunningMax);
      const k = j * 4;
      row.data[k] = 255 * v * v;            // dark -> teal -> white
      row.data[k + 1] = 255 * Math.sqrt(v) * 0.9;
      row.data[k + 2] = 255 * Math.sqrt(v) * 0.85;
      row.data[k + 3] = 255;
    }
    wg.putImageData(row, 0, 0);

    const { g, w, h } = fitCanvas($('cvWaterfall'));
    g.imageSmoothingEnabled = false;
    // map lag columns onto the same cm axis as the profile plot
    const x0 = DSP.lagToDistance(-PRE, p.fs, p.spacingM) * 100;
    const x1 = DSP.lagToDistance(n - PRE, p.fs, p.spacingM) * 100;
    const X = (cm) => 8 + (cm / xMax) * (w - 16);
    g.clearRect(0, 0, w, h);
    g.drawImage(wfCanvas, X(x0), 0, X(x1) - X(x0), h);
  }

  function drawResponse(resp, p) {
    const { g, w, h } = fitCanvas($('cvResponse'));
    g.clearRect(0, 0, w, h);
    const padB = 18, padT = 6, dbMin = -40;
    const lf0 = Math.log(p.f0), lf1 = Math.log(p.f1);
    const X = (f) => 8 + ((Math.log(f) - lf0) / (lf1 - lf0)) * (w - 16);
    const Y = (db) => padT + (Math.max(dbMin, db) / dbMin) * (h - padB - padT);
    g.strokeStyle = css('--line'); g.fillStyle = css('--muted'); g.font = '11px system-ui';
    for (const f of [2000, 4000, 8000, 12000, 16000, 20000, 24000]) {
      if (f < p.f0 || f > p.f1) continue;
      g.beginPath(); g.moveTo(X(f), padT); g.lineTo(X(f), h - padB); g.stroke();
      g.fillText(f / 1000 + 'k', X(f) + 2, h - 5);
    }
    for (const db of [-10, -20, -30]) {
      g.beginPath(); g.moveTo(8, Y(db)); g.lineTo(w - 8, Y(db)); g.stroke();
      g.fillText(db + ' dB', 10, Y(db) - 2);
    }
    g.strokeStyle = css('--accent'); g.lineWidth = 1.6; g.beginPath();
    resp.forEach((r, i) => (i ? g.lineTo(X(r.f), Y(r.db)) : g.moveTo(X(r.f), Y(r.db))));
    g.stroke();

    // usable band: contiguous region within 20 dB of the best band
    const ok = resp.filter((r) => r.db > -20);
    const top = ok.length ? ok[ok.length - 1].f : p.f1;
    const bot = ok.length ? ok[0].f : p.f0;
    const bw = top - bot;
    const res = (DSP.SPEED_OF_SOUND / (2 * bw)) * 100;
    $('respNote').textContent =
      `Within 20 dB of best: ~${(bot / 1000).toFixed(1)} to ${(top / 1000).toFixed(1)} kHz, ` +
      `so roughly ${res.toFixed(1)} cm depth resolution on this hardware.`;
  }

  // ---------- wiring ----------

  $('btnMic').onclick = enableMic;
  $('btnCal').onclick = calibrate;
  $('btnMeasure').onclick = measure;
  $('btnLive').onclick = toggleLive;
  $('btnHold').onclick = hold;
  $('btnMotion').onclick = enableMotion;
  $('btnCam').onclick = enableCamera;
  $('btnSession').onclick = runSession;
  $('btnCheck').onclick = livenessCheck;
  $('btnStart').onclick = start;
  $('btnContinue').onclick = () => {
    $('btnContinue').disabled = true;
    if (session.waiter) { const w = session.waiter; session.waiter = null; w(); }
  };
  $('btnStopSession').onclick = () => {
    session.running = false;
    if (session.waiter) { const w = session.waiter; session.waiter = null; w(); }
  };
  $('btnSave').onclick = saveJson;
  for (const id of ['f0', 'f1', 'dur', 'period', 'vol', 'speaker']) {
    $(id).addEventListener('change', () => {
      if (state.cal) { state.cal = null; setStatus('Settings changed. Calibrate again.'); }
    });
  }
})();
