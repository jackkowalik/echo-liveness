# Movement session: echo movement vs phone movement (accelerometer) per recording.
import json, sys, glob, numpy as np, collections
sys.path.insert(0,'../../analysis'); from gyro import arr, chirp, xcorr, accel_disp, bandpass
db=lambda x: 20*np.log10(np.abs(x)+1e-12); PRE,L=20,480
TG=['face-move','screen-move','face-still','phone-move-screen','paper-move']
rows=[]
for f in sorted(glob.glob('*_hold_*.json')):
    d=json.load(open(f))
    if d.get('target') not in TG: continue
    p=d['params']; fs=p['fs']; prf=fs/p['period']
    r=xcorr(arr(d['recording']), chirp(fs,p['f0'],p['f1'],p['dur'])); a=np.array(d['anchors'])
    S=np.array([r[x-PRE:x+L]/r[x] for x in a]); dist=(np.arange(PRE+L)-PRE)/fs*343/2*100
    z=(dist>=15)&(dist<50)
    # echo movement: energy of the slowly changing part (0.2-3 Hz) of the zone, relative to direct path
    Z=S[:,z]; Zf=np.array([bandpass(Z[:,k].real,prf,0.2,3)+1j*bandpass(Z[:,k].imag,prf,0.2,3) for k in range(Z.shape[1])]).T
    echo=db(np.sqrt((np.abs(Zf)**2).mean()))
    # phone movement from accelerometer, 0.2-3 Hz, 3D displacement std in mm
    tch=d['playStartPerfMs']+np.arange(len(S))*p['period']/fs*1000
    R=np.array([[np.nan if v is None else v for v in row] for row in d['motion']['rows']],float) if d.get('motion') else None
    if R is None: phone=np.nan
    else:
        disp=[accel_disp(np.interp(tch,R[:,0],R[:,i]),prf,0.2,3) for i in (1,2,3)]
        phone=np.sqrt(sum(np.std(x)**2 for x in disp))
    rows.append((d['target'],d['round'],echo,phone))
print(f"{'target':18s} n   echo movement (dB)        phone movement (mm)")
for t in TG:
    v=np.array([(e,p) for tt,_,e,p in rows if tt==t])
    if len(v): print(f"{t:18s} {len(v):2d}  {v[:,0].mean():6.1f} [{v[:,0].min():6.1f}..{v[:,0].max():6.1f}]   {np.nanmean(v[:,1]):5.1f} [{np.nanmin(v[:,1]):5.1f}..{np.nanmax(v[:,1]):5.1f}]")
# rule: live = echo movement high AND phone movement low. Fit thresholds on one round, test on the other.
live={'face-move'}; attack={'screen-move','phone-move-screen','paper-move'}
def fit(train):
    best=None
    for te in np.arange(-45,-15,0.5):
        for tp in np.arange(0.5,15,0.25):
            ok=[(e>te and p<tp)==(t in live) for t,_,e,p in train if t in live|attack]
            acc=np.mean(ok)
            if best is None or acc>best[0]: best=(acc,te,tp)
    return best
print("\nrule: LIVE if echo movement > A dB and phone movement < B mm  (thresholds fit on one round, tested on the other)")
for k in (1,2):
    tr=[x for x in rows if x[1]!=k]; te=[x for x in rows if x[1]==k]
    acc,A,B=fit(tr)
    res={t:np.mean([(e>A and p<B)==(t in live) for tt,_,e,p in te if tt==t]) for t in ['face-move','screen-move','phone-move-screen','paper-move']}
    print(f"  test round {k}: A={A:.1f} dB B={B:.2f} mm | "+'  '.join(f"{t}: {v:.0%} correct" for t,v in res.items()))
