# Residual of each run against a reference run (instead of the in-page calibration), in 2.5 cm bins.
import base64, json, sys, numpy as np
def prof(f):
    d=json.load(open(f)); a=lambda s: np.frombuffer(base64.b64decode(s),'<f4').astype(float)
    return d, a(d['profileRe'])+1j*a(d['profileIm'])
d0, ref = prof(sys.argv[1]); fs=d0['params']['fs']; pre=d0['pre']
dist=((np.arange(len(ref))-pre)/fs*343)/2*100
bins=np.arange(0,62.5,5)
print('run'.ljust(30)+''.join(f"{b:>6.0f}" for b in bins)+'  (cm, dB re direct path)')
for f in sys.argv[2:]:
    _, p = prof(f); r=np.abs(p-ref)
    print(f[:30].ljust(30)+''.join(f"{20*np.log10(r[(dist>=b)&(dist<b+5)].max()+1e-9):6.0f}" for b in bins))
