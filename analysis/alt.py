# Alternate-speaker recordings: compare bottom-speaker (L) and earpiece (R) views of the scene.
import json, sys, numpy as np
sys.path.insert(0,'../../analysis'); from gyro import arr, chirp, xcorr
PRE,L=20,420
db=lambda x: 20*np.log10(np.abs(x)+1e-12)
print(f"{'file':32s} {'n':>3s} | {'L zone':>6s} {'R zone':>6s} {'R-L':>5s} | {'L pk':>5s} {'R pk':>5s} | {'shape':>5s} | {'Lmot':>5s} {'Rmot':>5s} {'coh':>5s}")
for f in sys.argv[1:]:
    d=json.load(open(f)); p=d['params']
    if p.get('speaker')!='alt': continue
    fs=p['fs']; r=xcorr(arr(d['recording']), chirp(fs,p['f0'],p['f1'],p['dur'])); a=np.array(d['anchors'])
    S=np.array([r[x-PRE:x+L] for x in a]); scale=np.abs(r[a[0::2]]).mean(); S/=scale   # one common scale (bottom direct path)
    if d['kind']=='hold': S=S[20:]                                                       # drop first second
    SL,SR=S[0::2],S[1::2]; n=min(len(SL),len(SR)); SL,SR=SL[:n],SR[:n]
    dist=(np.arange(PRE+L)-PRE)/fs*343/2*100; z=(dist>=20)&(dist<50)
    mL,mR=np.abs(SL.mean(0)),np.abs(SR.mean(0))
    eL,eR=db(np.sqrt((mL[z]**2).mean())),db(np.sqrt((mR[z]**2).mean()))
    pL,pR=dist[z][np.argmax(mL[z])],dist[z][np.argmax(mR[z])]
    # shape similarity of the two static profiles in the zone (best over +-3 cm shift)
    x,y=mL[z]-mL[z].mean(),mR[z]-mR[z].mean(); best=max(np.corrcoef(np.roll(x,s),y)[0,1] for s in range(-8,9))
    # motion in the zone per view, and whether the two views see the same motion (rigid -> coherent)
    dL,dR=SL[:,z]-SL[:,z].mean(0),SR[:,z]-SR[:,z].mean(0)
    motL,motR=db(np.sqrt((np.abs(dL)**2).mean())),db(np.sqrt((np.abs(dR)**2).mean()))
    i=np.argmax((np.abs(dL)**2).mean(0)); j=np.argmax((np.abs(dR)**2).mean(0))
    tL=np.unwrap(np.angle(SL[:,z][:,i])); tR=np.unwrap(np.angle(SR[:,z][:,j]))
    coh=np.corrcoef(np.diff(tL),np.diff(tR))[0,1] if n>3 else np.nan
    print(f"{f[:32]:32s} {n:3d} | {eL:6.1f} {eR:6.1f} {eR-eL:5.1f} | {pL:5.1f} {pR:5.1f} | {best:5.2f} | {motL:5.1f} {motR:5.1f} {coh:+5.2f}")
