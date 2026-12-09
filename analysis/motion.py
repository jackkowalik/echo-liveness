# Micro-motion analysis of Hold runs: no calibration, only chirp-to-chirp changes within one recording.
import base64, json, sys, numpy as np
def arr(s): return np.frombuffer(base64.b64decode(s), dtype='<f4').astype(float)
def chirp(fs,f0,f1,dur,taper=0.2):
    n=round(dur*fs); t=np.arange(n)/fs; k=(f1-f0)/dur; nt=max(1,round(taper*n/2)); w=np.ones(n); i=np.arange(n)
    w[:nt]=0.5-0.5*np.cos(np.pi*i[:nt]/nt); w[n-nt:]=0.5-0.5*np.cos(np.pi*(n-1-i[n-nt:])/nt)
    return w*np.sin(2*np.pi*(f0*t+0.5*k*t*t))
def xcorr(x,c):
    N=1<<int(np.ceil(np.log2(len(x)+len(c)))); X=np.fft.fft(x,N)*np.conj(np.fft.fft(c,N))
    X[N//2:]=0; X[0]=0; X[1:N//2]*=2; return np.fft.ifft(X)[:len(x)]
db=lambda x: 20*np.log10(np.abs(x)+1e-12)
PRE, L = 20, 420
for f in sys.argv[1:]:
    d=json.load(open(f)); p=d['params']; fs=p['fs']; prf=fs/p['period']
    r=xcorr(arr(d['recording']), chirp(fs,p['f0'],p['f1'],p['dur']))
    S=np.array([r[a-PRE:a+L]/r[a] for a in d['anchors']])        # chirps x range bins, normalised to direct path
    S=S[int(1.0*prf):]                                             # drop first second (thumb leaving screen)
    dist=(np.arange(PRE+L)-PRE)/fs*343/2*100
    static=S.mean(0); dyn=S-static                                 # moving-target: remove what stays the same
    motion=np.sqrt((np.abs(dyn)**2).mean(0))
    # slow-time spectrum of the dynamic part per bin
    T=len(S); F=np.fft.rfftfreq(T,1/prf); spec=np.abs(np.fft.rfft(np.abs(S)-np.abs(S).mean(0),axis=0))
    def band(lo,hi,sel): m=(F>=lo)&(F<hi); return spec[m][:,sel].sum()
    print(f"\n=== {f}  chirps={T} prf={prf:.0f}Hz")
    print("  cm    static  motion   (dB re direct)")
    for lo in range(0,70,5):
        m=(dist>=lo)&(dist<lo+5)
        print(f"  {lo:2d}-{lo+5:<2d} {db(static[m].max()):7.1f} {db(motion[m].max()):7.1f}  " + '#'*max(0,int((db(motion[m].max())+60)/2)))
    sel=(dist>=15)&(dist<60)
    i=np.argmax(np.where(sel,motion,0)); 
    ph=np.unwrap(np.angle(S[:,i]/static[i] if abs(static[i])>0 else S[:,i]))
    fc=(p['f0']+p['f1'])/2; disp=ph*343/fc/(4*np.pi)*1000          # mm
    disp-=disp.mean()
    dspec=np.abs(np.fft.rfft(disp*np.hanning(T)))
    def peak(lo,hi): m=(F>=lo)&(F<hi); j=np.argmax(dspec[m]); return F[m][j], dspec[m][j]
    b=peak(0.15,0.6); h=peak(0.8,2.5); hi=dspec[(F>=3)].mean()
    print(f"  strongest motion bin {dist[i]:.1f} cm: displacement p2p {np.ptp(disp):.2f} mm, std {disp.std():.3f} mm")
    print(f"  breathing band peak {b[0]:.2f} Hz ({b[1]:.1f}), pulse band peak {h[0]:.2f} Hz ({h[1]:.1f}), >3Hz floor {hi:.2f}")
    # rigid vs non-rigid: correlation of motion between the two strongest moving bins >= 2 cm apart
    order=np.argsort(np.where(sel,motion,0))[::-1]; j=next(k for k in order if abs(dist[k]-dist[i])>=2)
    a1=np.abs(S[:,i]); a2=np.abs(S[:,j]); c=np.corrcoef(a1-a1.mean(),a2-a2.mean())[0,1]
    print(f"  2nd moving bin {dist[j]:.1f} cm, amplitude correlation with 1st: {c:+.2f}")
