import json, sys, glob, numpy as np, collections
sys.path.insert(0,'../../analysis'); from gyro import arr, chirp, xcorr
db=lambda x: 20*np.log10(np.abs(x)+1e-12); PRE,L=20,480
files=[f for f in sorted(glob.glob('*_hold_*.json')) if int(f[:3])>=79]
rows=collections.defaultdict(list); info={}
for f in files:
    d=json.load(open(f))
    if 'sessionId' not in d: continue
    p=d['params']; fs=p['fs']
    r=xcorr(arr(d['recording']), chirp(fs,p['f0'],p['f1'],p['dur'])); a=np.array(d['anchors'])
    S=np.array([r[x-PRE:x+L] for x in a])/np.abs(r[a[0::2]]).mean()
    SL,SR=(S[0::2],S[1::2]) if p['speaker']=='alt' else (S,S)
    n=min(len(SL),len(SR)); SL,SR=SL[:n],SR[:n]
    dist=(np.arange(PRE+L)-PRE)/fs*343/2*100
    def z(lo,hi,X): m=(dist>=lo)&(dist<hi); return db(np.sqrt((np.abs(X.mean(0)[m])**2).mean()))
    def mot(lo,hi,X): m=(dist>=lo)&(dist<hi); D=X[:,m]-X[:,m].mean(0); return db(np.sqrt((np.abs(D)**2).mean()))
    rows[d['target']].append((z(15,25,SL),z(25,40,SL),z(15,25,SR),z(25,40,SR),mot(15,40,SL),mot(15,40,SR)))
    info[d['target']]=(p['dur']*1000,p['speaker'],d['round'])
print(f"{'target':14s} n dur  spk  | L 15-25   L 25-40  | R 15-25   R 25-40  | motion L  motion R   (dB, mean+-sd)")
for t,v in rows.items():
    v=np.array(v); i=info[t]
    print(f"{t:14s} {len(v)} {i[0]:3.0f} {i[1]:4s} | "+' | '.join('  '.join(f"{v[:,k].mean():5.1f}+-{v[:,k].std():3.1f}" for k in ks) for ks in ((0,1),(2,3),(4,5))))
