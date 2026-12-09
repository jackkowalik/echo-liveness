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
PRE,L=20,420
print(f"{'file':34s} {'near':>5s} {'face':>5s} {'room':>5s} {'f-r':>5s} {'rigid':>6s} {'brth':>5s} {'brHz':>5s} {'pulse':>5s} {'puHz':>5s}")
for f in sys.argv[1:]:
    d=json.load(open(f)); p=d['params']; fs=p['fs']; prf=fs/p['period']
    r=xcorr(arr(d['recording']), chirp(fs,p['f0'],p['f1'],p['dur']))
    S=np.array([r[a-PRE:a+L]/r[a] for a in d['anchors']])[int(prf):]
    dist=(np.arange(PRE+L)-PRE)/fs*343/2*100
    dyn=S-S.mean(0); mot=np.sqrt((np.abs(dyn)**2).mean(0))
    zone=lambda a,b: db(np.sqrt((mot[(dist>=a)&(dist<b)]**2).mean()))
    near,face,room=zone(0,10),zone(22,50),zone(55,75)
    # rigidity: mean correlation of amplitude time series among top moving bins in 22-50 cm, >=1.5 cm apart
    sel=np.where((dist>=22)&(dist<50))[0]; order=sel[np.argsort(mot[sel])[::-1]]; picks=[]
    for k in order:
        if all(abs(dist[k]-dist[q])>=1.5 for q in picks): picks.append(k)
        if len(picks)==5: break
    A=np.abs(S[:,picks]); A=(A-A.mean(0))/(A.std(0)+1e-12); C=np.corrcoef(A.T); rigid=C[np.triu_indices(len(picks),1)].mean()
    # breathing / pulse from phase of best face bin, relative displacement (mm)
    i=picks[0]; fc=(p['f0']+p['f1'])/2
    disp=np.unwrap(np.angle(S[:,i]))*343/fc/(4*np.pi)*1000; disp=disp-np.polyval(np.polyfit(np.arange(len(disp)),disp,1),np.arange(len(disp)))
    T=len(disp); F=np.fft.rfftfreq(T,1/prf); sp=np.abs(np.fft.rfft(disp*np.hanning(T)))
    noise=np.median(sp[(F>=3)&(F<8)])+1e-12
    def pk(lo,hi): m=(F>=lo)&(F<hi); j=np.argmax(sp[m]); return F[m][j], sp[m][j]/noise
    bf,bs=pk(0.15,0.6); pf,ps=pk(0.8,2.2)
    print(f"{f[:34]:34s} {near:5.0f} {face:5.0f} {room:5.0f} {face-room:5.1f} {rigid:+6.2f} {bs:5.0f} {bf:5.2f} {ps:5.0f} {pf:5.2f}")
