// Camera <-> echo motion agreement on recordings made with the Camera (face landmarks) research tool.
//   SIGNED=1 LMIN=-50 LMAX=300 node analysis/camera_echo.js runs/<day>/*_hold_*.json
// For each recording:
//   camera: log of face size (mean of three rigid landmark spans in pixels: outer eye corners 33-263,
//           nose bridge to chin 168-152, face edges 234-454), resampled onto the chirp times, differentiated
//           (rate of change of log size, i.e. relative approach speed) and band-passed 0.3-3 Hz
//   echo:   ve from movementFeatures, the power-weighted echo velocity in the 15-50 cm zone, band-passed
//           0.3-3 Hz, before phone motion is removed
//   score:  peak normalised cross-correlation over a lag window (camera shifted LMIN..LMAX ms),
//           signed (SIGNED=1: approach on camera must match approach in the echo) or by magnitude
const fs=require('fs');const D=require('../dsp.js');
const f32=(b)=>{const x=Buffer.from(b,'base64');return new Float32Array(x.buffer,x.byteOffset,x.length/4)};
const ncc=(a,b)=>{const n=Math.min(a.length,b.length);let ma=0,mb=0;for(let i=0;i<n;i++){ma+=a[i];mb+=b[i]}ma/=n;mb/=n;let s=0,sa=0,sb=0;for(let i=0;i<n;i++){const x=a[i]-ma,y=b[i]-mb;s+=x*y;sa+=x*x;sb+=y*y}return s/Math.sqrt(sa*sb||1)};
const out=[];
for(const path of process.argv.slice(2)){const d=JSON.parse(fs.readFileSync(path,'utf8'));if(!d.camera)continue;const p=d.params;
const corr=D.analyticXcorr(f32(d.recording),D.makeChirp(p.fs,p.f0,p.f1,p.dur));
const {perChirp}=D.extractProfiles(corr,d.anchors,d.pre,Math.ceil(D.distanceToLag(0.8,p.fs))+1);
const m=D.movementFeatures(perChirp,{fs:p.fs,period:p.period,f0:p.f0,f1:p.f1,pre:d.pre,motion:d.motion.rows,playStartPerfMs:d.playStartPerfMs});
const cols=d.camera.columns, rows=d.camera.rows; const ci=(n)=>cols.indexOf(n);
const capOff=rows.map(r=>r[0]-r[1]); capOff.sort((a,b)=>a-b);
// face size: mean of three rigid spans in pixels
const sz=[],ts=[];
for(const r of rows){if(!r[2])continue;const w=r[3],h=r[4];const P=(i)=>[r[ci('x'+i)]*w,r[ci('y'+i)]*h];
const dd=(a,b)=>{const A=P(a),B=P(b);return Math.hypot(A[0]-B[0],A[1]-B[1])};
sz.push(Math.log((dd(33,263)+dd(168,152)+dd(234,454))/3));ts.push(r[1]!=null?r[1]:r[0]);}
const faceFrac=sz.length/rows.length;
const prf=m.prf, skip=Math.floor(prf/2), period=p.period;
const tAt=(k)=>d.playStartPerfMs+(skip+k+0.5)*period/p.fs*1000;
let best={r:0,lag:0};
if(sz.length>30){
 for(let lag=(+process.env.LMIN||-300);lag<=(+process.env.LMAX||300);lag+=10){
  // sample log size on a full chirp grid, derivative, band-filter, then align with ve
  const T=perChirp.length, grid=[];
  for(let i=0;i<T;i++){const t=d.playStartPerfMs+i*period/p.fs*1000+lag;let j=0;while(j<ts.length-2&&ts[j+1]<t)j++;const u=ts[j+1]===ts[j]?0:Math.min(1,Math.max(0,(t-ts[j])/(ts[j+1]-ts[j])));grid.push(sz[j]+u*(sz[j+1]-sz[j]));}
  const der=[];for(let i=0;i<T-1;i++)der.push((grid[i+1]-grid[i])*prf);
  const cv=D.bandFilter(der,prf,0.3,3,false,0.2).slice(skip,skip+m.ve.length);
  const r=ncc(cv,m.ve); if(process.env.SIGNED?r>best.r:Math.abs(r)>Math.abs(best.r))best={r,lag};
 }}
const snr=D.echoSnr(corr,d.anchors,perChirp,{fs:p.fs,pre:d.pre}).snrDb;const live=snr>=12&&m.indep>13&&m.explained<.65&&m.movingAtM>=.19;
console.log(path.split('/').pop().padEnd(32),`face ${(faceFrac*100).toFixed(0).padStart(3)}%  cam-echo r ${best.r.toFixed(2).padStart(5)} @ ${String(best.lag).padStart(4)}ms | echo rules: score ${m.indep.toFixed(0)} expl ${(m.explained*100).toFixed(0)}% ${(m.movingAtM*100).toFixed(0)}cm ${live?'LIVE':'no'} snr ${snr.toFixed(0)}`);
}
