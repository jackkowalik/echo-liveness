# Range-gated version: per distance bin, remove what the phone's motion explains, keep what moves on its own.
import json, sys, glob, numpy as np
sys.path.insert(0,'../../analysis'); from gyro import arr, chirp, xcorr, bandpass
from move2 import accel_vel
PRE,L=20,480
TG=['face-move','screen-move','face-still','phone-move-screen','paper-move']
def features(d):
    p=d['params']; fs=p['fs']; prf=fs/p['period']; lam=343/((p['f0']+p['f1'])/2)*1000
    r=xcorr(arr(d['recording']), chirp(fs,p['f0'],p['f1'],p['dur'])); a=np.array(d['anchors'])
    S=np.array([r[x-PRE:x+L]/r[x] for x in a]); dist=(np.arange(PRE+L)-PRE)/fs*343/2*100
    z=(dist>=15)&(dist<50); Z=S[:,z]; dz=dist[z]
    tch=d['playStartPerfMs']+np.arange(len(S))*p['period']/fs*1000
    R=np.array([[np.nan if v is None else v for v in row] for row in d['motion']['rows']],float)
    V=np.array([accel_vel(np.interp(tch,R[:,0],R[:,i]),prf) for i in (1,2,3)])[:,1:].T     # T-1 x 3
    k=int(prf)//2
    dphi=np.angle(Z[1:]*np.conj(Z[:-1])); vb=dphi*lam/(4*np.pi)*prf                           # T-1 x bins, mm/s
    pw=np.abs(Z).mean(0)
    keep=pw>np.percentile(pw,50)                                                               # ignore the weakest half of bins (phase is noise there)
    indep=[]; expl=[]
    for b in np.where(keep)[0]:
        v=bandpass(vb[:,b],prf,0.3,3)[k:]; X=V[k:]
        c,*_=np.linalg.lstsq(X,v,rcond=None); res=v-X@c
        indep.append(np.std(res)); expl.append(1-np.var(res)/max(np.var(v),1e-9))
    indep=np.array(indep); expl=np.array(expl); top=np.argsort(indep)[::-1][:5]
    # whole-scene version (power-weighted average velocity): catches the phone being waved at a target
    w=np.abs(Z[1:]*Z[:-1]); ve=bandpass((vb*w).sum(1)/w.sum(1),prf,0.3,3)[k:]
    c,*_=np.linalg.lstsq(V[k:],ve,rcond=None); r2=1-np.var(ve-V[k:]@c)/max(np.var(ve),1e-9)
    return dict(indep=indep[top].mean(), expl_top=expl[top].mean(), expl_med=np.median(expl), r2=r2,
                phone=np.sqrt((V[k:]**2).sum(1).mean()))
if __name__=='__main__':
    rows=[]
    for f in sorted(glob.glob('*_hold_*.json')):
        d=json.load(open(f))
        if d.get('target') in TG and d.get('motion'): rows.append(dict(t=d['target'],rnd=d['round'],**features(d)))
    print(f"{'target':18s} indep-motion(mm/s)        explained(top bins)   explained(median bin)")
    for t in TG:
        v=[x for x in rows if x['t']==t]
        f=lambda key,pct=False: (' '.join(f"{x[key]:4.0%}" if pct else f"{x[key]:4.1f}" for x in v))
        print(f"{t:18s} {f('indep')}\n{'':18s} {f('expl_top',1)}\n{'':18s} {f('expl_med',1)}")
    live={'face-move'}; att={'screen-move','phone-move-screen'}
    for key,sign in [('indep',1),('expl_med',-1),('expl_top',-1)]:
        out=[]
        for k in (1,2):
            tr=[x for x in rows if x['rnd']!=k and x['t'] in live|att]; te=[x for x in rows if x['rnd']==k and x['t'] in live|att|{'paper-move'}]
            vals=sorted(x[key] for x in tr); cands=[(vals[i]+vals[i+1])/2 for i in range(len(vals)-1)]
            T=max(cands,key=lambda T: np.mean([((sign*(x[key]-T))>0)==(x['t'] in live) for x in tr]))
            out.append({t: [((sign*(x[key]-T))>0)==(t in live) for x in te if x['t']==t] for t in ['face-move','screen-move','phone-move-screen','paper-move']})
        tot={t: f"{sum(sum(o[t]) for o in out)}/{sum(len(o[t]) for o in out)}" for t in out[0]}
        print(f"held-out rule on {key:9s}: face accepted {tot['face-move']}, screen caught {tot['screen-move']}, phone-move caught {tot['phone-move-screen']}, paper caught {tot['paper-move']}")

    print("\ncombined rule: LIVE if indep > A and whole-scene explained < B  (fit on one round, test on the other)")
    out=[]
    for k in (1,2):
        tr=[x for x in rows if x['rnd']!=k and x['t'] in live|att]; te=[x for x in rows if x['rnd']==k]
        best=None
        for A in sorted(x['indep'] for x in tr):
            for B in sorted(x['r2'] for x in tr):
                for A2,B2 in ((A-1e-6,B+1e-6),):
                    acc=np.mean([((x['indep']>A2) and (x['r2']<B2))==(x['t'] in live) for x in tr])
                    if best is None or acc>best[0]: best=(acc,A2,B2)
        _,A,B=best
        out.append({t: [((x['indep']>A) and (x['r2']<B))==(t in live) for x in te if x['t']==t] for t in ['face-move','screen-move','phone-move-screen','paper-move','face-still']})
        print(f"  round {k}: A={A:.1f} mm/s  B={B:.0%}")
    tot={t: f"{sum(sum(o[t]) for o in out)}/{sum(len(o[t]) for o in out)}" for t in out[0]}
    print(f"  held-out: face-move accepted {tot['face-move']}, screen caught {tot['screen-move']}, phone-move caught {tot['phone-move-screen']}, paper caught {tot['paper-move']}, face-still rejected {tot['face-still']}")
