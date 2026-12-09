# Face vs spoof on the dataset session, leave-one-round-out (train on 2 rounds, test on the 3rd).
import json, sys, glob, numpy as np
sys.path.insert(0,'../../analysis'); from gyro import arr, chirp, xcorr
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler
from sklearn.pipeline import make_pipeline
db=lambda x: 20*np.log10(np.abs(x)+1e-12); PRE,L=20,480
X={}; y=[]; rnd=[]; tgt=[]
feats=[]
for f in sorted(glob.glob('*_hold_*.json')):
    if int(f[:3])<79: continue
    d=json.load(open(f))
    if 'sessionId' not in d or d['target']=='empty': continue
    p=d['params']; fs=p['fs']; prf=fs/p['period']
    r=xcorr(arr(d['recording']), chirp(fs,p['f0'],p['f1'],p['dur'])); a=np.array(d['anchors'])
    S=np.array([r[x-PRE:x+L]/r[x] for x in a])
    dist=(np.arange(PRE+L)-PRE)/fs*343/2*100
    edges=np.arange(12,52,2.0)
    st=np.abs(S.mean(0)); D=S-S.mean(0); mo=np.sqrt((np.abs(D)**2).mean(0))
    # slow-time spectrum of amplitude in the zone: fraction of motion energy above 1 Hz (jitter vs sway)
    zone=(dist>=15)&(dist<45); A=np.abs(S[:,zone]); A=A-A.mean(0); P=np.abs(np.fft.rfft(A,axis=0))**2; F=np.fft.rfftfreq(len(A),1/prf)
    hf=P[F>1].sum()/P[F>0].sum()
    stat=[db(st[(dist>=e)&(dist<e+2)].max()) for e in edges]
    mot=[db(mo[(dist>=e)&(dist<e+2)].max()) for e in edges]
    # amplitude correlation between neighbouring zone bins (rigid surfaces move as one)
    C=np.corrcoef(A.T); nb=np.nanmean([C[i,i+6] for i in range(len(C)-6)])
    # motion sensors: phone shake level
    shake=np.nan
    if d.get('motion'):
        R=np.array([[np.nan if v is None else v for v in row] for row in d['motion']['rows']],float); shake=np.nanstd(R[:,7:10])
    feats.append(dict(stat=stat, mot=mot, hf=hf, nb=nb, shake=shake))
    y.append(int(d['target'].startswith('face'))); rnd.append(d['round']); tgt.append(d['target'])
y=np.array(y); rnd=np.array(rnd); tgt=np.array(tgt)
def M(keys):
    cols=[]
    for k in keys:
        v=np.array([np.atleast_1d(f[k]) for f in feats],float); cols.append(v)
    return np.hstack(cols)
print(f"recordings: {len(y)}  faces {y.sum()}  spoofs {len(y)-y.sum()}  (chance with 'always spoof' = {1-y.mean():.0%})\n")
for name,keys in [('echo strength profile',['stat']),('motion profile',['mot']),('motion texture (hf, rigidity)',['hf','nb']),
                  ('strength+motion',['stat','mot']),('everything',['stat','mot','hf','nb'])]:
    Xm=M(keys); pred=np.zeros(len(y)); prob=np.zeros(len(y))
    for k in np.unique(rnd):
        tr,te=rnd!=k,rnd==k
        clf=make_pipeline(StandardScaler(),LogisticRegression(C=0.1,max_iter=2000,class_weight='balanced')).fit(Xm[tr],y[tr])
        pred[te]=clf.predict(Xm[te]); prob[te]=clf.predict_proba(Xm[te])[:,1]
    acc=(pred==y).mean(); tpr=pred[y==1].mean(); fpr=pred[y==0].mean()
    per=' '.join(f"{t}:{(pred[tgt==t]==y[tgt==t]).mean():.0%}" for t in ['face-12in','face-8in','paper-12in','paper-8in','paper-tilt','screen-photo'])
    print(f"{name:32s} acc {acc:4.0%} | faces passed {tpr:4.0%} | spoofs passed {fpr:4.0%} | {per}")
v=np.array([[f['hf'],f['nb'],f['shake']] for f in feats])
print("\nmeans by target:  hf-motion-frac  neighbour-corr  phone-shake(deg/s)")
for t in ['face-12in','face-8in','paper-12in','paper-8in','paper-tilt','screen-photo']:
    m=v[tgt==t]; print(f"  {t:13s} {np.nanmean(m[:,0]):.2f}  {np.nanmean(m[:,1]):+.2f}  {np.nanmean(m[:,2]):.1f}")
