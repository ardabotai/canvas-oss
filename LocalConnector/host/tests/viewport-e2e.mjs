// Synthetic client -> real relay -> native owned Chrome -> agent-browser -> A/V.
// No production identity, device, or browser profile is used.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {connect} from 'node:net';
import {spawn} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync,chmodSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createDisplayRelay} from '../../../DisplayRelay/server.mjs';
const secret=()=>randomBytes(32).toString('base64url');
const state=mkdtempSync(join(tmpdir(),'cv-'));
const binary=resolve(process.env.CANVAS_TEST_BINARY||'LocalConnector/cli/target/debug/canvas');
const env={...process.env,NOVA_LOCAL_STATE_DIR:state};
const sessionID='viewport-e2e';
const chromeLog=join(state,'synthetic-chrome.log');
if(process.platform==='linux'&&process.env.CI&&env.NOVA_HOST_CHROME){
 const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
 const wrapper=join(state,'chrome');
 writeFileSync(wrapper,`#!/bin/sh\nexec ${quote(env.NOVA_HOST_CHROME)} --enable-logging=stderr "$@" 2>${quote(chromeLog)}\n`);
 chmodSync(wrapper,0o700);env.NOVA_HOST_CHROME=wrapper;
}
async function cli(command,args){
 return new Promise((done,fail)=>{const p=spawn(binary,[command],{env,stdio:['pipe','pipe','pipe']});let out='',err='';p.stdout.on('data',c=>out+=c);p.stderr.on('data',c=>err+=c);p.on('error',fail);p.on('exit',code=>{try{const v=JSON.parse(out);if(code||v.ok!==true)fail(Error(JSON.stringify(v)));else done(v);}catch(e){fail(Error(`${command}: ${e.message} ${err.slice(-300)}`));}});p.stdin.end(JSON.stringify(args));});
}
function ipc(command){return new Promise((done,fail)=>{const socket=connect(join(state,'host',sessionID,'live.sock'));let out='';socket.setTimeout(45000,()=>socket.destroy(Error('worker timeout')));socket.on('connect',()=>socket.write(JSON.stringify(command)+'\n'));socket.on('data',b=>out+=b);socket.on('end',()=>{try{done(JSON.parse(out));}catch(e){fail(e);}});socket.on('error',fail);});}
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',r));
const webDisplay=readFileSync(new URL('../../../Web/lib/display.ts',import.meta.url),'utf8').replace('export function readDisplay(container: HTMLElement | null)','function readDisplay(container)');
const fixture=createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}main{width:100vw;height:100vh;background:#246;color:white;display:grid;place-items:center}button{font:32px sans-serif}</style><main><button id="state">retained state</button></main><script>${webDisplay};window.loadedOnce=Math.random();new ResizeObserver(()=>document.querySelector('button').textContent=innerWidth+' x '+innerHeight).observe(document.querySelector('main'));const audio=new AudioContext();const tone=audio.createOscillator();tone.connect(audio.destination);tone.start();</script>`);});
const relay=createDisplayRelay({directory:join(state,'relay'),pollMS:500});
let host=false;
try{
 await listen(fixture);await listen(relay.server);
 const base='http://127.0.0.1:'+relay.server.address().port;
 const call=async(path,body,token,headers={})=>{const response=await fetch(base+'/display'+path,{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{}),...headers},body:JSON.stringify(body)});return response.json();};
 const device=(await call('/register',{installationKey:secret()})).result;
 const pairing=await call('/session',{},device.deviceToken);
 const claim=(await call('/claim',{code:pairing.pairing.code,claimKey:secret(),computer:'isolated CI renderer'})).result;
 const lease=secret(),headers={'x-nova-host-lease':lease};
 await call('/host/open',{instance:lease},claim.hostToken);
 host=true;const started=await cli('host_start',{sessionID,presentationURL:'http://127.0.0.1:'+fixture.address().port,mode:'headless'});host=true;
 assert.equal(started.ok,true);await call('/host/ready',{},claim.hostToken,headers);
 const next=async()=> (await (await fetch(base+'/display/host/next',{headers:{authorization:'Bearer '+claim.hostToken,...headers}})).json()).result;
 const script=async(source)=>{const r=await ipc({command:'browser',action:'script',script:'return '+source+';'});return r.result;};
 let retained,previousStream;
 for(const [width,height,dpr] of [[1280,720,1],[800,600,1.5],[540,936,2],[936,540,2]]){
  const target={container:{width,height},viewport:{width,height},screen:{width,height},devicePixelRatio:dpr,suggestedBackingStore:{width:Math.round(width*dpr),height:Math.round(height*dpr)},physicalDpi:null};
  await call('/session',{display:target},device.deviceToken);
  const update=await next();assert.deepEqual(update.display,target);
  const previousClosed=previousStream?new Promise(r=>previousStream.once('close',r)):Promise.resolve();
  assert.equal((await ipc({command:'display',display:update.display})).ok,true);
  await previousClosed;
  assert.equal((await call('/host/display',{display:target},claim.hostToken,headers)).ok,true);
  assert.deepEqual((await call('/agent/status',{},claim.agentToken)).display,target);
  const inspection=await script('JSON.stringify({display:readDisplay(document.querySelector("main")),state:loadedOnce})');
  const parsed=JSON.parse(typeof inspection==='string'?inspection:inspection.value??inspection.result);
  assert(Math.abs(parsed.display.devicePixelRatio-dpr)<0.00001,'Chrome DPR roundoff only');
  assert(Math.abs(parsed.display.container.width-width)<0.001);
  assert(Math.abs(parsed.display.container.height-height)<0.001);
  assert.deepEqual({...parsed.display,container:{width,height},devicePixelRatio:dpr},target);
  retained??=parsed.state;assert.equal(parsed.state,retained,'resize must retain the same document and state');
  const image=await ipc({command:'browser',action:'screenshot'});
  const jpeg=Buffer.from(image.result.image,'base64');
  let jpegSize;
  for(let at=2;at<jpeg.length;){if(jpeg[at++]!==255)continue;let marker=jpeg[at++];if(marker===216||marker===217)continue;const length=jpeg.readUInt16BE(at);if([192,193,194].includes(marker)){jpegSize={width:jpeg.readUInt16BE(at+5),height:jpeg.readUInt16BE(at+3)};break;}at+=length;}
  assert.deepEqual(jpegSize,target.suggestedBackingStore,'agent screenshot must use the captured viewport and DPR');
  // Start the real native encoder; inspect both WebM tracks before closing.
  const stream=connect(join(state,'host',sessionID,'live.sock'));
  const parts=[];await new Promise((done,fail)=>{let all=Buffer.alloc(0);const timeout=setTimeout(()=>fail(Error('no A/V')),15000);stream.on('error',fail);stream.on('connect',()=>stream.write('{"command":"stream"}\n'));stream.on('data',b=>{all=Buffer.concat([all,b]);if(all.length>3000&&all.indexOf(Buffer.from([0x9d,0x01,0x2a]))>0){clearTimeout(timeout);parts.push(all);done();}});});
  previousStream=stream;
  const data=parts[0],offset=data.indexOf(10)+1;assert(data.subarray(offset).includes(Buffer.from('V_VP8')));assert(data.subarray(offset).includes(Buffer.from('A_OPUS')));
  const key=data.indexOf(Buffer.from([0x9d,0x01,0x2a]),offset);assert(key>offset,'real VP8 keyframe');
  const scale=Math.min(1,1920/(width*dpr),1080/(height*dpr));
  assert.equal(data.readUInt16LE(key+3)&16383,Math.max(2,Math.round(width*dpr*scale/2)*2));
  assert.equal(data.readUInt16LE(key+5)&16383,Math.max(2,Math.round(height*dpr*scale/2)*2));
  // Exercise the public bounded workload selector against the owned capture.
  const profile=width===1280?'static':'animation';
  assert.equal((await cli('host_profile',{sessionID,profile})).profile,profile);
  let metrics;
  for(let attempt=0;attempt<20;attempt++){
   const status=await ipc({command:'status'});metrics=status.streamMetrics;
   if(metrics?.active && metrics.profile===profile && metrics.videoEncoded>0)break;
   await new Promise(r=>setTimeout(r,100));
  }
  assert.equal(metrics.profile,profile);assert(metrics.videoEncoded>0);
  assert(metrics.encodedBytes>0);assert.equal(metrics.endToEndLatencyMs,null);
  assert.equal(metrics.receiverRenderedFrames,null);
  console.log(`verified ${width}x${height} CSS px @ ${dpr}: relay, native viewport, same-page agent inspection, screenshot and VP8/Opus`);
 }
}catch(error){
 // This profile visits only the synthetic fixture and has no production identity.
 // Print bounded, plain-text Chrome errors when CI startup fails.
 if(existsSync(chromeLog))console.error(readFileSync(chromeLog,'utf8').slice(-12000).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,''));
 throw error;
}finally{
 if(host)await cli('host_stop',{sessionID}).catch(()=>{});
 await relay.close();await new Promise(r=>fixture.close(r));rmSync(state,{recursive:true,force:true});
}
