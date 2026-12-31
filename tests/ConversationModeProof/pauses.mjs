import fs from 'node:fs'; import http from 'node:http'
import { chromium } from '../../browser-runtime/node_modules/playwright-core/index.mjs'
// node pauses.mjs <directory with speech recordings>: does the pause detector end a recording early?
const dir=process.argv[2].replace(/\/?$/,'/'), src=fs.readFileSync(new URL('../../frontend/src/lib/speech/input.js',import.meta.url),'utf8')
const detector=src.slice(src.indexOf('export function pauseDetector'),src.indexOf('/** A recording sent')).replace('export ','')
const clips=new Map(fs.readdirSync(dir).map(name=>['/'+name,fs.readFileSync(dir+name)]))
const server=http.createServer((q,r)=>{r.end(clips.get(q.url)||'<p>')}).listen(0,'127.0.0.1');await new Promise(r=>server.on('listening',r))
const b=await chromium.launch({args:['--no-sandbox']}),p=await b.newPage();await p.goto('http://127.0.0.1:'+server.address().port+'/')
const out=await p.evaluate(async({files,detector})=>{
 const make=new Function(detector+';return pauseDetector');const rows=[]
 for(const f of files)for(const gain of [1,0.25])for(const noise of [0.0005,0.01]){
  const a=await new OfflineAudioContext(1,16000,16000).decodeAudioData(await(await fetch('/'+f)).arrayBuffer()),x=a.getChannelData(0),rate=a.sampleRate,win=Math.round(1024*rate/48000),step=Math.round(rate/20)
  const lead=20,tail=60,n=Math.floor(x.length/step),lv=[]
  for(let i=0;i<lead+n+tail;i++){let s=0;const o=(i-lead)*step;for(let k=0;k<win;k++){const v=(o+k>=0&&o+k<x.length?x[o+k]*gain:0)+(Math.random()*2-1)*noise*1.73;s+=v*v}lv.push(Math.sqrt(s/win))}
  // longest true gap: silence relative to the clip's own level
  const speech=lv.slice(lead,lead+n),top=[...speech].sort((a,b)=>b-a)[Math.floor(n*.1)];let gap=0,g=0;for(const v of speech){if(v<top*.08+noise*1.3)gap=Math.max(gap,++g);else g=0}
  const d=make()();let end=null,spoke=null;lv.forEach((v,i)=>{const s=d(v);if(s.spoke&&spoke===null)spoke=i;if(s.ended&&end===null)end=i})
  rows.push({f,gain,noise,dur:+(n/20).toFixed(1),spoke:spoke===null?null:(spoke-lead)/20,endAfter:end===null?null:+((end-lead-n)/20).toFixed(2),gap:gap/20})
 }return rows},{files:fs.readdirSync(dir),detector})
for(const g of [1,.25])for(const no of [.0005,.01]){const r=out.filter(x=>x.gain===g&&x.noise===no);const early=r.filter(x=>x.endAfter!==null&&x.endAfter<0);console.log('gain',g,'noise',no,'clips',r.length,'not heard',r.filter(x=>x.spoke===null).length,'never ended',r.filter(x=>x.spoke!==null&&x.endAfter===null).length,'cut early',early.length,JSON.stringify(early.slice(0,6).map(x=>[x.f,x.dur,x.endAfter,'gap',x.gap])),'max start delay',Math.max(...r.map(x=>x.spoke??0)))}
await b.close();server.close()
