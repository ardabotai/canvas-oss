// Real WebCodecs + muxer, synthetic local canvas/audio; no receiver or live service.
// node .../stream-benchmark.mjs --playwright /path/to/playwright --seconds 8
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
const arg=(key,fallback)=>{const i=process.argv.indexOf(key);return i<0?fallback:process.argv[i+1]};
const {chromium}=await import(pathToFileURL(join(resolve(arg('--playwright','Web/node_modules/@playwright/test')),'index.mjs')));
const seconds=Number(arg('--seconds','8'));assert(seconds>=3&&seconds<=60);
const source=readFileSync(new URL('../extension/capture.js',import.meta.url),'utf8');
const server=createServer((req,res)=>res.end('<!doctype html><canvas width="1920" height="1080"></canvas>'));
await new Promise(r=>server.listen(0,'127.0.0.1',r));
let browser;
const report={scope:'synthetic loopback canvas + real Chromium WebCodecs; no physical device or network receiver',seconds,results:[]};
try{
 browser=await chromium.launch({executablePath:process.env.NOVA_HOST_CHROME||undefined,args:['--autoplay-policy=no-user-gesture-required']});
 report.browser=browser.version();
 for(const workload of ['static','animated'])for(const profile of ['animation','static']){
  const page=await browser.newPage();await page.goto(`http://127.0.0.1:${server.address().port}`);
  const cdp=await page.context().newCDPSession(page);await cdp.send('Performance.enable');
  await page.addScriptTag({content:source});
  const begin=(await cdp.send('Performance.getMetrics')).metrics;
  const result=await page.evaluate(async({workload,profile,seconds})=>{
   const canvas=document.querySelector('canvas'),g=canvas.getContext('2d');let frame=0,raf;
   // Same cadence in both workloads isolates spatial complexity + profile cost.
   const draw=()=>{g.fillStyle=workload==='static'?'#18222c':`hsl(${frame%360} 60% 20%)`;g.fillRect(0,0,1920,1080);g.fillStyle='#fff';g.font='80px monospace';g.fillText(workload==='static'?'21°C · clear · 12:00':String(frame),80,150);g.fillRect(workload==='static'?80:(frame*17)%1800,400,120,120);frame++;raf=requestAnimationFrame(draw);};draw();
   const audio=new AudioContext({sampleRate:48000}),tone=audio.createOscillator(),sink=audio.createMediaStreamDestination();tone.connect(sink);tone.start();
   const stream=new MediaStream([...canvas.captureStream(30).getVideoTracks(),...sink.stream.getAudioTracks()]);let bytes=0;
   globalThis.deliverChunk=async({generation,data})=>{if(generation===1)bytes+=atob(data).length;};
   encodeStream(stream);setStreamProfile(profile);startRecording(1);
   await new Promise(r=>setTimeout(r,seconds*1000));
   const stats=captureStats();stopRecording(1);
   // Reconnect proves a fresh generation and counters; stale stop cannot close it.
   startRecording(2);stopRecording(1);const reconnected=captureStats().generation===2;
   await disposeCapture();cancelAnimationFrame(raf);tone.stop();await audio.close();
   return {bytes,stats,error:globalThis.captureError,reconnected};
  },{workload,profile,seconds});
  const end=(await cdp.send('Performance.getMetrics')).metrics;
  const metric=(list,name)=>list.find(m=>m.name===name)?.value;
  const busy=(metric(end,'TaskDuration')-metric(begin,'TaskDuration'))/(metric(end,'Timestamp')-metric(begin,'Timestamp'))*100;
  assert.equal(result.error,null);assert(result.stats.videoEncoded>0);assert(result.bytes>0);assert(result.reconnected);
  report.results.push({workload,profile,bytes:result.bytes,bitsPerSecond:Math.round(result.bytes*8/seconds),rendererMainThreadBusyPercent:busy,...result.stats});
  await page.close();
 }
 const out=arg('--out',null);if(out)writeFileSync(out,JSON.stringify(report,null,2)+'\n');
 console.log(JSON.stringify(report,null,2));
}finally{await browser?.close();await new Promise(r=>server.close(r));}
