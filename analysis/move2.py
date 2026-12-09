# Echo velocity (from phase change between chirps) minus phone velocity (from accelerometer).
import json, sys, glob, numpy as np
sys.path.insert(0,'../../analysis'); from gyro import arr, chirp, xcorr, bandpass
PRE,L=20,480
TG=['face-move','screen-move','face-still','phone-move-screen','paper-move']
def accel_vel(a, prf, lo=0.3, hi=3):
    X=np.fft.rfft(a-a.mean()); F=np.fft.rfftfreq(len(a),1/prf); ok=(F>=lo)&(F<=hi); V=np.zeros_like(X)
    V[ok]=X[ok]/(2j*np.pi*F[ok]); return np.fft.irfft(V,len(a))*1000      # mm/s
def main():
    rows=[]
    for f in     sorted(glob.glob('*_hold_*.json')):
        d=json.load(open(f))
        if d.get('target') not in TG or not d.get('motion'): continue
        p=d['params']; fs=p['fs']; prf=fs/p['period']; lam=343/((p['f0']+p['f1'])/2)*1000   # mm
        r=xcorr(arr(d['recording']), chirp(fs,p['f0'],p['f1'],p['dur'])); a=np.array(d['anchors'])
        S=np.array([r[x-PRE:x+L]/r[x] for x in a]); dist=(np.arange(PRE+L)-PRE)/fs*343/2*100
        z=(dist>=15)&(dist<50); Z=S[:,z]
        # per-bin radial velocity from phase change between consecutive chirps, weighted by echo power
        dphi=np.angle(Z[1:]*np.conj(Z[:-1])); w=np.abs(Z[1:]*Z[:-1])
        v_bins=dphi*lam/(4*np.pi)*prf                                              # mm/s, + = moving away
        v_echo=(v_bins*w).sum(1)/w.sum(1); v_echo=bandpass(v_echo,prf,0.3,3)
        tch=d['playStartPerfMs']+np.arange(len(S))*p['period']/fs*1000
        R=np.array([[np.nan if v is None else v for v in row] for row in d['motion']['rows']],float)
        V=np.array([accel_vel(np.interp(tch,R[:,0],R[:,i]),prf) for i in (1,2,3)])[:,1:]   # x,y,z phone velocity
        # how much of the echo velocity is explained by phone motion (least squares on x,y,z)
        k=int(prf)//2; ve=v_echo[k:]; Vk=V[:,k:].T
        coef,*_=np.linalg.lstsq(Vk,ve,rcond=None); expl=Vk@coef
        resid=ve-expl
        rows.append(dict(t=d['target'],rnd=d['round'],echo=np.std(ve),phone=np.sqrt((V[:,k:]**2).sum(0).mean()),
                         resid=np.std(resid),r2=1-np.var(resid)/max(np.var(ve),1e-9),
                         own=np.std(ve)/max(np.sqrt((V[:,k:]**2).sum(0).mean()),1e-9)))
    print(f"{'target':18s}  echo vel  phone vel  explained-by-phone  echo/phone  (mm/s, mean over 8)")
    for t in TG:
        v=[x for x in rows if x['t']==t]
        m=lambda key: np.mean([x[key] for x in v]); s=lambda key: f"[{min(x[key] for x in v):.1f}..{max(x[key] for x in v):.1f}]"
        print(f"{t:18s}  {m('echo'):5.1f} {s('echo'):12s} {m('phone'):5.1f} {s('phone'):12s} {m('r2'):5.0%}   {m('own'):5.2f} {s('own')}")
    live={'face-move'}; attack={'screen-move','phone-move-screen','paper-move'}
    print("\nrule: LIVE if echo velocity / phone velocity > T  (T fit on one round, tested on the other)")
    for k in (1,2):
        tr=[x for x in rows if x['rnd']!=k and x['t'] in live|attack]; te=[x for x in rows if x['rnd']==k]
        T=max(np.arange(0.5,10,0.05),key=lambda T: np.mean([(x['own']>T)==(x['t'] in live) for x in tr]))
        print(f"  test round {k}: T={T:.2f} | "+'  '.join(f"{t}: {np.mean([(x['own']>T)==(t in live) for x in te if x['t']==t]):.0%}" for t in ['face-move','screen-move','phone-move-screen','paper-move']))
    print("\nper recording: share of echo movement explained by phone movement")
    for t in TG:
        print(f"  {t:18s} "+' '.join(f"{x['r2']:4.0%}" for x in rows if x['t']==t))
    print("\nrule: LIVE if explained-by-phone < T  (T fit on one round, tested on the other)")
    for k in (1,2):
        tr=[x for x in rows if x['rnd']!=k and x['t'] in live|attack]; te=[x for x in rows if x['rnd']==k]
        T=max(np.arange(0,1,0.01),key=lambda T: np.mean([(x['r2']<T)==(x['t'] in live) for x in tr]))
        print(f"  test round {k}: T={T:.2f} | "+'  '.join(f"{t}: {np.mean([(x['r2']<T)==(t in live) for x in te if x['t']==t]):.0%}" for t in ['face-move','screen-move','phone-move-screen','paper-move']))
    print("\nsame rule, video-replay attacks only (screen-move, phone-move-screen); paper handled by a later layer")
    att2={'screen-move','phone-move-screen'}
    for k in (1,2):
        tr=[x for x in rows if x['rnd']!=k and x['t'] in live|att2]; te=[x for x in rows if x['rnd']==k]
        T=max(np.arange(0,1,0.01),key=lambda T: (np.mean([(x['r2']<T)==(x['t'] in live) for x in tr]), -abs(T-0.5)))
        print(f"  test round {k}: T={T:.2f} | "+'  '.join(f"{t}: {np.mean([(x['r2']<T)==(t in live) for x in te if x['t']==t]):.0%}" for t in ['face-move','screen-move','phone-move-screen']))


if __name__=='__main__':
    main()
