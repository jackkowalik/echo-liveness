# Compare matched filter vs deconvolution vs device-whitened deconvolution on real recordings.
import base64, json, sys, numpy as np
def arr(s): return np.frombuffer(base64.b64decode(s), dtype='<f4').astype(float)
def chirp(fs,f0,f1,dur,taper=0.2):
    n=round(dur*fs); t=np.arange(n)/fs; k=(f1-f0)/dur; nt=max(1,round(taper*n/2)); w=np.ones(n); i=np.arange(n)
    w[:nt]=0.5-0.5*np.cos(np.pi*i[:nt]/nt); w[n-nt:]=0.5-0.5*np.cos(np.pi*(n-1-i[n-nt:])/nt)
    return w*np.sin(2*np.pi*(f0*t+0.5*k*t*t))
PRE, L, N = 40, 480, 2048
def profiles(f, method, gate_ms=0.35, lam=1e-2):
    d=json.load(open(f)); p=d['params']; fs=p['fs']; c=chirp(fs,p['f0'],p['f1'],p['dur']); rec=arr(d['recording'])
    F=np.fft.fftfreq(N,1/fs); C=np.fft.fft(c,N)
    band=(F>=p['f0'])&(F<=p['f1']); W=np.zeros(N)
    fb=F[band]; W[band]=np.sin(np.pi*(fb-p['f0'])/(p['f1']-p['f0']))**2      # Hann across the band (positive freqs only -> analytic)
    Hs=[]
    for a in d['anchors']:
        seg=rec[a-PRE:a-PRE+N]; X=np.fft.fft(seg,N)
        if method=='matched': H=X*np.conj(C)/np.max(np.abs(C))**2*2*(F>0)
        else: H=X*np.conj(C)/(np.abs(C)**2+1e-3*np.max(np.abs(C))**2)
        Hs.append(H)
    Hs=np.array(Hs)
    if method=='matched': out=np.fft.ifft(Hs,axis=1)
    else:
        if method=='whiten':
            h=np.fft.ifft(Hs.mean(0)*(F>0)*2); g=int(gate_ms/1000*fs)
            win=np.zeros(N); i0=PRE-10; win[i0:PRE+g]=1; tl=12; win[PRE+g:PRE+g+tl]=0.5+0.5*np.cos(np.pi*np.arange(tl)/tl)
            G=np.fft.fft(np.real(h*win)*2,N)                                    # device response from gated direct path
            G=G/np.max(np.abs(G[band])); Hs=Hs*np.conj(G)/(np.abs(G)**2+lam)
        out=np.fft.ifft(Hs*W,axis=1)
    # align each to its own peak near PRE, normalise to peak
    res=[]
    for o in out:
        k=PRE-8+np.argmax(np.abs(o[PRE-8:PRE+8])); s=o[k-20:k+L]/o[k]; res.append(s)
    return d, np.array(res), fs
db=lambda x: 20*np.log10(np.abs(x)+1e-12)
def cm(fs): return (np.arange(20+L)-20)/fs*343/2*100
if __name__=='__main__':
    for f in sys.argv[1:]:
        print(f"\n=== {f}   level of the direct-path tail (dB re peak), mean over chirps")
        print("method       " + ''.join(f"{x:>6}cm" for x in (2,4,6,8,10,15,20,30)))
        for m in ('matched','deconv','whiten'):
            d,S,fs=profiles(f,m); D=cm(fs); A=np.abs(S).mean(0)
            print(f"{m:12s} " + ''.join(f"{db(A[(D>=x-1)&(D<x+1)].max()):8.1f}" for x in (2,4,6,8,10,15,20,30)))
