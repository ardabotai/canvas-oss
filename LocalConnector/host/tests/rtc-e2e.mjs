// Isolated real Chromium RTP encode/decode + authenticated relay signaling.
// No physical panel, TURN, WAN or production endpoints.
import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomBytes} from 'node:crypto';
import {createDisplayRelay} from '../../../DisplayRelay/server.mjs';
const arg=(key,fallback)=>{const i=process.argv.indexOf(key);return i<0?fallback:process.argv[i+1]};
const {chromium}=await import(pathToFileURL(join(resolve(arg('--playwright','Web/node_modules/@playwright/test')),'index.mjs')));
const secret=()=>randomBytes(32).toString('base64url'),dir=mkdtempSync(join(tmpdir(),'canvas-rtc-e2e-'));
const relay=createDisplayRelay({directory:dir,webrtcEnabled:true,pollMS:50});
const pageServer=createServer((req,res)=>res.end('<!doctype html><canvas width="640" height="360"></canvas><video autoplay muted playsinline></video>'));
await new Promise(r=>relay.server.listen(0,'127.0.0.1',r));await new Promise(r=>pageServer.listen(0,'127.0.0.1',r));
const base='http://127.0.0.1:'+relay.server.address().port;
const call=async(path,body={},token,headers={})=>{const response=await fetch(base+'/display'+path,{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{}),...headers},body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});const value=await response.json();assert.equal(response.status,200,`${path}: ${value.error?.code}`);return value;};
let browser;
const results={scope:'synthetic local captured canvas/tone -> production RTC sender -> authenticated HTTP signaling -> Chromium RTP decode/video callbacks/audio PCM; not Android/WAN/TURN/physical audio',cases:[]};
try {
 const device=(await call('/register',{installationKey:secret()})).result;
 const session=await call('/session',{},device.deviceToken);
 const claim=(await call('/claim',{code:session.pairing.code,claimKey:secret(),computer:'isolated-rtc-fixture'})).result;
 const lease=secret(),headers={'x-nova-host-lease':lease};
 const host=(path,body={})=>call('/host'+path,body,claim.hostToken,headers),peer=(path,body={})=>call(path,path==='/rtc/open'?{generation:claim.generation,...body}:body,device.deviceToken);
 await call('/host/open',{instance:lease},claim.hostToken);await host('/ready',{rtcCapable:true});
 browser=await chromium.launch({executablePath:process.env.NOVA_HOST_CHROME||undefined,args:['--autoplay-policy=no-user-gesture-required']});results.browser=browser.version();
 const sender=await browser.newPage(),receiver=await browser.newPage();
 for(const page of [sender,receiver])await page.goto('http://127.0.0.1:'+pageServer.address().port);
 await sender.addScriptTag({content:readFileSync(new URL('../extension/rtc.js',import.meta.url),'utf8')});
 await sender.addScriptTag({content:readFileSync(new URL('../extension/capture.js',import.meta.url),'utf8')});
 await sender.evaluate(()=>{
  const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d');let frame=0;
  globalThis.workload='static';globalThis.drawTimer=setInterval(()=>{ctx.fillStyle=workload==='static'?'#224466':`hsl(${frame%360} 50% 25%)`;ctx.fillRect(0,0,640,360);ctx.fillStyle='white';ctx.font='48px sans-serif';ctx.fillText(workload==='static'?'Canvas 21°C':String(frame),30,90);frame++;},33);
  globalThis.audio=new AudioContext();const tone=audio.createOscillator(),sink=audio.createMediaStreamDestination();tone.frequency.value=440;tone.connect(sink);tone.start();
  WIDTH=640;HEIGHT=360;globalThis.fixtureStream=new MediaStream([...canvas.captureStream(30).getVideoTracks(),...sink.stream.getAudioTracks()]);encodeStream(fixtureStream);setStreamProfile('animation');
 });
 const rpc=command=>sender.evaluate(c=>rtcCommand(c),command);
 async function direct(workload) {
  await sender.evaluate(w=>globalThis.workload=w,workload);
  const began=Date.now(),before=relay.metrics().bytesForwarded,id=(await peer('/rtc/open')).result.rtcID;
  assert.equal((await host('/rtc/poll')).result.type,'rtc_offer');
  const offer=await rpc({action:'offer',rtcID:id});assert(offer.ok,offer.error);
  await host('/rtc/offer',{rtcID:id,sdp:offer.sdp});const incoming=(await peer('/rtc/poll',{rtcID:id})).result;
  const answer=await receiver.evaluate(async sdp=>{
   globalThis.frames=0;globalThis.firstFrameAt=null;globalThis.pc=new RTCPeerConnection({iceServers:[]});
   const stream=new MediaStream(),video=document.querySelector('video');video.srcObject=stream;
   const frame=()=>{frames++;firstFrameAt??=Date.now();globalThis.frameCallback=video.requestVideoFrameCallback(frame);};globalThis.frameCallback=video.requestVideoFrameCallback(frame);
   globalThis.rxAudio=new AudioContext();globalThis.analyser=rxAudio.createAnalyser();analyser.fftSize=512;const silent=rxAudio.createGain();silent.gain.value=0;analyser.connect(silent);silent.connect(rxAudio.destination);
   pc.ontrack=e=>{stream.addTrack(e.track);if(e.track.kind==='audio')rxAudio.createMediaStreamSource(new MediaStream([e.track])).connect(analyser);};
   await pc.setRemoteDescription({type:'offer',sdp});await pc.setLocalDescription(await pc.createAnswer());
   await new Promise(resolve=>{if(pc.iceGatheringState==='complete')return resolve();const timer=setTimeout(done,3000);function done(){clearTimeout(timer);pc.removeEventListener('icegatheringstatechange',changed);resolve();}function changed(){if(pc.iceGatheringState==='complete')done();}pc.addEventListener('icegatheringstatechange',changed);});
   return pc.localDescription.sdp;
  },incoming.sdp);
  await peer('/rtc/answer',{rtcID:id,sdp:answer});const signal=(await host('/rtc/poll')).result;
  assert.equal(signal.type,'rtc_answer');assert((await rpc({action:'answer',rtcID:id,sdp:signal.sdp})).ok);
  await receiver.waitForFunction(()=>frames>5&&pc.connectionState==='connected',null,{timeout:12000});
  await new Promise(r=>setTimeout(r,3000));
  const received=await receiver.evaluate(async()=>{
   const stats=await pc.getStats();let video,audio,pair;
   stats.forEach(r=>{if(r.type==='inbound-rtp'){if(r.kind==='video')video=r;if(r.kind==='audio')audio=r;}if(r.type==='transport'&&r.selectedCandidatePairId)pair=stats.get(r.selectedCandidatePairId);});
   const samples=new Float32Array(analyser.fftSize);analyser.getFloatTimeDomainData(samples);let energy=0;for(const v of samples)energy+=v*v;
   return {renderCallbacks:frames,firstFrameAt,framesDecoded:video?.framesDecoded??null,bytesReceived:(video?.bytesReceived||0)+(audio?.bytesReceived||0),audioPackets:audio?.packetsReceived??0,audioPcmRms:Math.sqrt(energy/samples.length),localCandidateType:pair?stats.get(pair.localCandidateId)?.candidateType:null,remoteCandidateType:pair?stats.get(pair.remoteCandidateId)?.candidateType:null};
  });
  const sent=await rpc({action:'stats',rtcID:id});assert(sent.ok);assert(sent.stats.bytesSent>0);assert(received.framesDecoded>5);assert(received.audioPackets>0);assert(received.audioPcmRms>0.001);assert.equal(received.localCandidateType,'host');assert.equal(received.remoteCandidateType,'host');assert.equal(relay.metrics().bytesForwarded,before);
  await host('/rtc/stats',{rtcID:id,stats:sent.stats});await peer('/rtc/stats',{rtcID:id,stats:{state:'connected',sampleAgeMs:0,firstFrameRendered:true,framesRendered:null,framesDecoded:received.framesDecoded,bytesReceived:received.bytesReceived,audioPacketsReceived:received.audioPackets}});
  results.cases.push({workload,transport:'webrtc',elapsedMs:Date.now()-began,startupToFirstFrameMs:received.firstFrameAt-began,relayMediaBytes:relay.metrics().bytesForwarded-before,sender:sent.stats,receiver:received});
  await peer('/rtc/close',{rtcID:id,reason:'closed'});assert.equal((await host('/rtc/poll')).result.type,'rtc_stop');await rpc({action:'stop',rtcID:id});
  await receiver.evaluate(async()=>{document.querySelector('video').cancelVideoFrameCallback(frameCallback);pc.close();await rxAudio.close();document.querySelector('video').srcObject=null;});
 }
 await direct('static');await direct('animated');
 // Failed negotiation is closed before real production WebM/HTTP fallback.
 const failed=(await peer('/rtc/open')).result.rtcID;await host('/rtc/poll');assert((await rpc({action:'offer',rtcID:failed})).ok);
 const timeoutBegan=Date.now();let timeoutCommand;
 do { await new Promise(r=>setTimeout(r,500));timeoutCommand=(await host('/rtc/poll')).result; } while(timeoutCommand.type==='pending' && Date.now()-timeoutBegan<26000);
 assert.equal(timeoutCommand.type,'rtc_stop');assert.equal(timeoutCommand.reason,'timeout');assert.equal(timeoutCommand.rtcID,failed);await rpc({action:'stop',rtcID:failed});
 results.negotiationExpiryMs=Date.now()-timeoutBegan;
 const chunks=[];const media=request(base+'/display/media',{headers:{authorization:'Bearer '+device.deviceToken}},res=>{assert.equal(res.statusCode,200);res.on('data',b=>chunks.push(b));});media.on('error',()=>{});media.end();
 const command=await (await fetch(base+'/display/host/next',{headers:{authorization:'Bearer '+claim.hostToken,...headers}})).json();assert.equal(command.result.type,'stream');
 const upload=request(base+'/display/host/media',{method:'POST',headers:{authorization:'Bearer '+claim.hostToken,...headers,'x-nova-stream-id':command.result.streamID,'content-type':'video/webm'}},res=>res.resume());upload.on('error',()=>{});upload.flushHeaders();
 await sender.exposeFunction('relayChunk',value=>{upload.write(Buffer.from(value.data,'base64'));});
 await sender.evaluate(()=>{globalThis.deliverChunk=relayChunk;startRecording(100);});
 await new Promise(r=>setTimeout(r,3000));await sender.evaluate(()=>stopRecording(100));upload.end();await new Promise(r=>setTimeout(r,300));media.destroy();
 const bytes=Buffer.concat(chunks);assert(bytes.length>1000);
 const decoded=await receiver.evaluate(async b64=>{const bytes=Uint8Array.from(atob(b64),c=>c.charCodeAt(0));const video=document.querySelector('video');video.src=URL.createObjectURL(new Blob([bytes],{type:'video/webm'}));await video.play();await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('fallback_decode_timeout')),5000);video.requestVideoFrameCallback(()=>{clearTimeout(timer);resolve();});});const result={width:video.videoWidth,height:video.videoHeight};video.pause();URL.revokeObjectURL(video.src);return result;},bytes.toString('base64'));
 assert.equal(decoded.width,640);assert.equal(decoded.height,360);results.cases.push({transport:'https-fallback',forced:'real-server-negotiation-deadline',bytes:bytes.length,decoded});
 await direct('animated'); // reconnect after fallback
 await sender.evaluate(async()=>{clearInterval(drawTimer);await disposeCapture();await audio.close();});
 const output=arg('--out',null);if(output)writeFileSync(output,JSON.stringify(results,null,2)+'\n');console.log(JSON.stringify(results,null,2));
} finally {await browser?.close();await relay.close();await new Promise(r=>pageServer.close(r));rmSync(dir,{recursive:true,force:true});}
