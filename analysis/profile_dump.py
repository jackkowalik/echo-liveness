import base64, json, sys, numpy as np
def arr(s): return np.frombuffer(base64.b64decode(s), dtype='<f4')
for path in sys.argv[1:]:
    d = json.load(open(path)); p = d['params']; fs = p['fs']; pre = d['pre']
    re, im = arr(d['profileRe']), arr(d['profileIm'])
    prof = re + 1j*im
    rec = arr(d['recording'])
    lag = np.arange(len(prof)) - pre
    dist = (lag/fs*343 + p['spacingM'])/2*100
    print(f"\n{path}  fs={fs} peakSample={d['peakSample']:.3f} anchors={d['anchors'][:3]}.. diffs={np.diff(d['anchors'])[:4]}")
    print(" mic:", {k: d['micSettings'].get(k) for k in ('echoCancellation','noiseSuppression','autoGainControl','sampleRate')})
    if d.get('calibrationRe'):
        cal = arr(d['calibrationRe']) + 1j*arr(d['calibrationIm'])
        diff = np.abs(prof - cal)
    else:
        diff = np.abs(prof)
    raw = np.abs(prof)
    # print profile in 2.5 cm bins from 0 to 70 cm, in dB re direct path
    for lo in np.arange(0, 70, 2.5):
        m = (dist >= lo) & (dist < lo+2.5)
        if m.any():
            print(f"  {lo:5.1f}cm raw {20*np.log10(raw[m].max()+1e-9):6.1f} dB  resid {20*np.log10(diff[m].max()+1e-9):6.1f} dB")
