# Compare phone movement measured by the accelerometer with movement measured from the echo.
import base64, json, sys, numpy as np
def arr(s): return np.frombuffer(base64.b64decode(s), dtype='<f4').astype(float)
def chirp(fs,f0,f1,dur,taper=0.2):
    n=round(dur*fs); t=np.arange(n)/fs; k=(f1-f0)/dur; nt=max(1,round(taper*n/2)); w=np.ones(n); i=np.arange(n)
    w[:nt]=0.5-0.5*np.cos(np.pi*i[:nt]/nt); w[n-nt:]=0.5-0.5*np.cos(np.pi*(n-1-i[n-nt:])/nt)
    return w*np.sin(2*np.pi*(f0*t+0.5*k*t*t))
def xcorr(x,c):
    N=1<<int(np.ceil(np.log2(len(x)+len(c)))); X=np.fft.fft(x,N)*np.conj(np.fft.fft(c,N))
    X[N//2:]=0; X[0]=0; X[1:N//2]*=2; return np.fft.ifft(X)[:len(x)]
def bandpass(x, fs, lo, hi):
    X=np.fft.rfft(x-x.mean()); F=np.fft.rfftfreq(len(x),1/fs); X[(F<lo)|(F>hi)]=0; return np.fft.irfft(X,len(x))
PRE,L=20,420
def load(f):
    d=json.load(open(f)); p=d['params']; fs=p['fs']; prf=fs/p['period']
    r=xcorr(arr(d['recording']), chirp(fs,p['f0'],p['f1'],p['dur']))
    S=np.array([r[a-PRE:a+L]/r[a] for a in d['anchors']])
    tch=d['playStartPerfMs']+np.arange(len(S))*p['period']/fs*1000          # chirp times (ms)
    R=np.array([[np.nan if v is None else v for v in row] for row in d['motion']['rows']],float)
    # resample sensors onto chirp times
    M={c: np.interp(tch, R[:,0], R[:,i]) for i,c in enumerate(d['motion']['columns']) if i}
    dist=(np.arange(PRE+L)-PRE)/fs*343/2*100
    return d,p,prf,S,M,dist
def accel_disp(a, prf, lo=0.4, hi=4):
    # double-integrate in the frequency domain within a band (drift-free), metres -> mm
    X=np.fft.rfft(a-a.mean()); F=np.fft.rfftfreq(len(a),1/prf); w=2*np.pi*F; ok=(F>=lo)&(F<=hi)
    D=np.zeros_like(X); D[ok]=-X[ok]/(w[ok]**2); return np.fft.irfft(D,len(a))*1000
def echo_disp(S, dist, lo_cm, hi_cm, fc):
    # displacement of the strongest echo in a zone from the phase of its (tracked) bin, mm
    sel=np.where((dist>=lo_cm)&(dist<hi_cm))[0]
    mag=np.abs(S[:,sel]-S.mean(0)[sel]) + 0.0
    i=sel[np.argmax(np.abs(S[:,sel]).mean(0))]
    ph=np.unwrap(np.angle(S[:,i])); return ph*343/fc/(4*np.pi)*1000, dist[i]
if __name__=='__main__':
    for f in sys.argv[1:]:
        d,p,prf,S,M,dist=load(f); fc=(p['f0']+p['f1'])/2; skip=int(prf)
        print(f"\n=== {f}")
        for zone in [(15,35),(25,45),(35,60)]:
            e,at=echo_disp(S,dist,*zone,fc); e=bandpass(e,prf,0.4,4)[skip:]
            best=None
            for ax in ('accX','accY','accZ'):
                a=accel_disp(M[ax],prf)[skip:]
                for lag in range(-6,7):
                    a2=np.roll(a,lag); c=np.corrcoef(a2[10:-10],e[10:-10])[0,1]
                    if best is None or abs(c)>abs(best[0]): best=(c,ax,lag,np.std(a2)/max(np.std(e),1e-9))
            print(f"  echo at {at:5.1f} cm  echo p2p {np.ptp(e):5.1f} mm | best sensor {best[1]} corr {best[0]:+.2f} lag {best[2]*50:+d} ms  sensor/echo amplitude {best[3]:.2f}")
