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
    };
  }
  // Anything that changes the transmitted signal or its level invalidates calibration.
  const calKey = (p) => [p.fs, p.f0, p.f1, p.dur, p.period, p.vol].join('|');

  const setStatus = (msg) => { $('status').textContent = msg; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function enableMic() {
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
    setStatus('Mic on. Clear the space in front of the device, then calibrate.');
  }

  // Play the chirp sequence once and return everything the mic heard meanwhile.
  async function playAndRecord(seq, vol, lead = 0.25, tail = 0.25) {
    const ctx = state.ctx;
    const buf = ctx.createBuffer(1, seq.length, ctx.sampleRate);
    buf.copyToChannel(seq, 0);
    const node = ctx.createBufferSource();
    node.buffer = buf;
    const g = ctx.createGain();
    g.gain.value = vol;
    node.connect(g).connect(ctx.destination);

    state.chunks = [];
    state.recording = true;
    node.start(ctx.currentTime + lead);
    await sleep((lead + seq.length / ctx.sampleRate + tail) * 1000);
    state.recording = false;

    const total = state.chunks.reduce((n, c) => n + c.length, 0);
    const rec = new Float32Array(total);
    let o = 0;
    for (const c of state.chunks) { rec.set(c, o); o += c.length; }
    return rec;
  }

  async function runOnce(p, count, lead, tail) {
    const chirp = DSP.makeChirp(p.fs, p.f0, p.f1, p.dur);
    const seq = DSP.makeSequence(chirp, count, p.period);
    const rec = await playAndRecord(seq, p.vol, lead, tail);
    if (rec.length < seq.length) throw new Error('Recording came back short; is the mic muted?');

    let peakSample = 0;
    for (let i = 0; i < rec.length; i++) peakSample = Math.max(peakSample, Math.abs(rec[i]));

    const corr = DSP.analyticXcorr(rec, chirp);
    const anchors = DSP.findAnchors(DSP.magnitude(corr.re, corr.im), count, p.period);
    const len = Math.ceil(DSP.distanceToLag(Math.max(p.rmax, 0.3) + 0.3, p.fs, p.spacingM)) + 1;
    const { avg, perChirp } = DSP.extractProfiles(corr, anchors, PRE, len);
    return { chirp, rec, anchors, avg, perChirp, peakSample };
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
      setStatus('Calibrated. Now hold paper or your face in front and press Measure.' + clip + quiet);
      drawProfile(r.avg, null, p, null);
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
      state.last = { params: p, label: $('label').value, metrics: a.m, call: a.call, run: r, cal: state.cal };
      $('btnSave').disabled = false;
      setStatus(a.hasCal ? 'Done.' : 'Done, but calibrate first for a meaningful result.');
    } catch (e) {
      setStatus('Measurement failed: ' + e.message);
    }
    state.busy = false;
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
    const arr = (x) => Array.from(x, (v) => +v.toFixed(7));
    const out = {
      created: new Date().toISOString(),
      userAgent: navigator.userAgent,
      label: L.label,
      params: L.params,
      metrics: L.metrics,
      call: L.call,
      anchors: L.run.anchors,
      profile: { re: arr(L.run.avg.re), im: arr(L.run.avg.im) },
      calibration: L.cal ? { re: arr(L.cal.avg.re), im: arr(L.cal.avg.im) } : null,
      recording: arr(L.run.rec),
      micSettings: state.stream.getAudioTracks()[0].getSettings(),
    };
    const blob = new Blob([JSON.stringify(out)], { type: 'application/json' });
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
  $('btnSave').onclick = saveJson;
  for (const id of ['f0', 'f1', 'dur', 'period', 'vol']) {
    $(id).addEventListener('change', () => {
      if (state.cal) { state.cal = null; setStatus('Settings changed. Calibrate again.'); }
    });
  }
})();
