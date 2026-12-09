# How stable is the direct path chirp-to-chirp and run-to-run, with and without sub-sample alignment?
import base64, json, sys, numpy as np
def arr(s): return np.frombuffer(base64.b64decode(s), dtype='<f4').astype(float)
def chirp(fs,f0,f1,dur,taper=0.2):
    n=round(dur*fs); t=np.arange(n)/fs; k=(f1-f0)/dur; nt=max(1,round(taper*n/2)); w=np.ones(n)
    i=np.arange(n); w[:nt]=0.5-0.5*np.cos(np.pi*i[:nt]/nt); w[n-nt:]=0.5-0.5*np.cos(np.pi*(n-1-i[n-nt:])/nt)
    return w*np.sin(2*np.pi*(f0*t+0.5*k*t*t))
def analytic_xcorr(x,c):
    N=1<<int(np.ceil(np.log2(len(x)+len(c)))); X=np.fft.fft(x,N)*np.conj(np.fft.fft(c,N))
    X[N//2:]=0; X[0]=0; X[1:N//2]*=2; return np.fft.ifft(X)[:len(x)]
def segs(d, frac):
    p=d['params']; fs=p['fs']; c=chirp(fs,p['f0'],p['f1'],p['dur']); r=analytic_xcorr(arr(d['recording']),c)
    out=[]
    for a in d['anchors']:
        s=r[a-20:a+1200].copy()
        if frac:
            m=np.abs(r[a-1:a+2]); delta=0.5*(m[0]-m[2])/(m[0]-2*m[1]+m[2])  # parabolic peak offset
            N=4096; S=np.fft.fft(s,N); f=np.fft.fftfreq(N); s=np.fft.ifft(S*np.exp(2j*np.pi*f*delta))[:len(s)]
            ref=s[20]
        else: ref=r[a]
        out.append(s/ref)
    return np.array(out)
def db(x): return 20*np.log10(np.abs(x)+1e-12)
fa, fb = sys.argv[1], sys.argv[2]
A, B = json.load(open(fa)), json.load(open(fb))
print('UA:', A['userAgent'][:110])
for frac in (False, True):
    sa, sb = segs(A,frac), segs(B,frac)
    within = np.abs(sa - sa.mean(0)).mean(0)
    between = np.abs(sb.mean(0)-sa.mean(0))
    zones=[(0,25),(25,60),(60,120),(120,240)]  # samples after direct; 1 sample ~ 0.36 cm
    print('fractional' if frac else 'integer  ', ' '.join(f"[{a*0.357:.0f}-{b*0.357:.0f}cm] within {db(within[20+a:20+b].max()):6.1f} between {db(between[20+a:20+b].max()):6.1f}" for a,b in zones))
