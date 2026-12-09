# Track how far the echo in a zone shifts (in range) from chirp to chirp, compare to accelerometer.
import sys, numpy as np
sys.path.insert(0, '../../analysis'); from gyro import load, accel_disp, bandpass
for f in sys.argv[1:]:
    d,p,prf,S,M,dist=load(f); skip=int(prf)
    cmPerBin=dist[1]-dist[0]
    print(f"\n=== {f}")
    for lo,hi in [(18,35),(25,45),(30,55)]:
        sel=(dist>=lo)&(dist<hi); A=np.abs(S[:,sel]); A=A-A.mean(1,keepdims=True)
        # sub-bin shift of each chirp's zone profile vs the time-average, via FFT cross-correlation peak
        ref=A.mean(0); n=len(ref); N=1<<int(np.ceil(np.log2(4*n)))
        shifts=[]
        for row in A:
            c=np.fft.irfft(np.fft.rfft(row,N)*np.conj(np.fft.rfft(ref,N)),N); c=np.concatenate([c[-n:],c[:n]])
            k=np.argmax(c); 
            if 0<k<len(c)-1: k=k+0.5*(c[k-1]-c[k+1])/(c[k-1]-2*c[k]+c[k+1])
            shifts.append((k-n)*cmPerBin*10)   # mm of range
        e=bandpass(np.array(shifts),prf,0.4,4)[skip:]
        best=None
        for ax in ('accX','accY','accZ'):
            a=accel_disp(M[ax],prf)[skip:]
            for lag in range(-6,7):
                a2=np.roll(a,lag); c=np.corrcoef(a2[10:-10],e[10:-10])[0,1]
                if best is None or abs(c)>abs(best[0]): best=(c,ax,lag,np.std(a2)/max(np.std(e),1e-9))
        print(f"  zone {lo}-{hi} cm: echo range p2p {np.ptp(e):5.1f} mm | {best[1]} corr {best[0]:+.2f} lag {best[2]*50:+d} ms  sensor/echo {best[3]:.2f}")
