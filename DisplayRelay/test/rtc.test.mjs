import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createDisplayRelay} from '../server.mjs';
import {createIceIssuer} from '../ice.mjs';
import {createRtcSessions,validateRtcStats} from '../rtc.mjs';
const secret=()=>randomBytes(32).toString('base64url');
async function fixture(t, enabled=true, iceIssuer) {
 const dir=mkdtempSync(join(tmpdir(),'canvas-rtc-'));let now=1000000;
 const relay=createDisplayRelay({directory:dir,webrtcEnabled:enabled,now:()=>now,pollMS:50,iceIssuer});
 await new Promise(r=>relay.server.listen(0,'127.0.0.1',r));
 t.after(async()=>{await relay.close();rmSync(dir,{recursive:true,force:true});});
 const base='http://127.0.0.1:'+relay.server.address().port;
 const call=async(path,body={},token,headers={})=>{const res=await fetch(base+'/display'+path,{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{}),...headers},body:JSON.stringify(body),signal:AbortSignal.timeout(2000)});return {status:res.status,...await res.json()};};
 const device=(await call('/register',{installationKey:secret()})).result;
 const session=await call('/session',{},device.deviceToken);
 const claim=(await call('/claim',{code:session.pairing.code,claimKey:secret(),computer:'fixture'})).result;
 const lease=secret(),headers={'x-nova-host-lease':lease};
 await call('/host/open',{instance:lease},claim.hostToken);
 const host=(path,body={})=>call('/host'+path,body,claim.hostToken,headers);
 const peer=(path,body={})=>call(path,path==='/rtc/open'?{generation:claim.generation,...body}:body,device.deviceToken);
 await host('/ready',{rtcCapable:true});
 return {dir,relay,call,host,peer,device,claim,advance:ms=>now+=ms};
}
test('RTC is default-off and requires host capability, with no legacy media mutation',async t=>{
 const f=await fixture(t,false);
 assert.equal((await f.peer('/session')).rtcAvailable,false);
 assert.equal((await f.peer('/rtc/open')).error.code,'rtc_unavailable');
 assert.equal(f.relay.metrics().activeRtc,0);
});
test('authenticated bounded offer/answer isolates roles, attempts and authored control queue',async t=>{
 const f=await fixture(t),opened=await f.peer('/rtc/open'),id=opened.result.rtcID;
 assert.equal((await f.call('/rtc/open',{},f.claim.agentToken)).status,401);
 assert.equal((await f.call('/host/rtc/poll',{},f.claim.hostToken)).status,409);
 assert.equal((await f.peer('/rtc/open')).error.code,'rtc_attempt_active');
 assert.equal((await f.host('/rtc/poll')).result.type,'rtc_offer');
 const offer='v=0\r\na=private-address-fixture\r\n';
 assert.equal((await f.host('/rtc/offer',{rtcID:id,sdp:offer})).ok,true);
 assert.equal((await f.peer('/rtc/poll',{rtcID:id})).result.sdp,offer);
 assert.equal((await f.peer('/rtc/answer',{rtcID:id,sdp:'v=0\r\na=answer'})).ok,true);
 assert.equal((await f.peer('/rtc/answer',{rtcID:id,sdp:'v=0\r\na=answer'})).ok,true);
 assert.equal((await f.host('/rtc/poll')).result.type,'rtc_answer');
 assert.equal((await f.host('/rtc/poll')).result.type,'pending');
 assert.equal((await f.peer('/rtc/answer',{rtcID:id,sdp:'v=0\r\na=other'})).error.code,'rtc_answer_conflict');
 assert.equal((await f.host('/rtc/offer',{rtcID:id,sdp:'v=0'+ 'x'.repeat(131072)})).error.code,'invalid_rtc_sdp');
 const status=await f.call('/agent/status',{},f.claim.agentToken);
 assert(!JSON.stringify(status).includes('private-address-fixture'));
 assert(!readFileSync(join(f.dir,'devices.json'),'utf8').includes('private-address-fixture'));
 await f.peer('/rtc/close',{rtcID:id,reason:'fallback'});
 const next=(await f.peer('/rtc/open')).result.rtcID;
 assert.notEqual(next,id);
 assert.equal((await f.peer('/rtc/close',{rtcID:id})).status,409);
 assert.equal(f.relay.metrics().activeRtc,1);
 await f.peer('/reset');
 assert.equal(f.relay.metrics().activeRtc,0);
 assert.equal((await f.host('/rtc/poll')).status,401);
});
test('expired attempts reject late SDP and reset admission',async t=>{
 const f=await fixture(t),id=(await f.peer('/rtc/open')).result.rtcID;
 f.advance(20001);
 assert.equal((await f.host('/rtc/offer',{rtcID:id,sdp:'v=0'})).error.code,'rtc_attempt_expired');
 assert.equal(f.relay.metrics().activeRtc,0);
});
test('RTC stats reject private addresses and distinguish first render from decoded frames',async t=>{
 const f=await fixture(t),id=(await f.peer('/rtc/open')).result.rtcID;
 await f.host('/rtc/offer',{rtcID:id,sdp:'v=0'});
 await f.peer('/rtc/answer',{rtcID:id,sdp:'v=0'});
 const stats={state:'connected',sampleAgeMs:0,framesDecoded:10,framesRendered:null,firstFrameRendered:false,bytesReceived:100};
 assert.equal((await f.peer('/rtc/stats',{rtcID:id,stats:{...stats,address:'192.0.2.1'}})).status,400);
 await f.peer('/rtc/stats',{rtcID:id,stats});
 assert.equal((await f.call('/agent/status',{},f.claim.agentToken)).rtc.state,'connecting');
 await f.host('/rtc/stats',{rtcID:id,stats:{state:'connected',sampleAgeMs:0,bytesSent:100}});
 await f.peer('/rtc/stats',{rtcID:id,stats:{...stats,firstFrameRendered:true}});
 f.advance(1000);
 const status=await f.call('/agent/status',{},f.claim.agentToken);
 assert.equal(status.rtc.state,'connected');
 assert.equal(status.rtc.device.framesRendered,null);
 assert.equal(status.rtc.device.sampleAgeMs,1000);
 assert.equal(status.relayBytesForwarded,0);
});
test('RTC controller bounds capacity and cleans stale connected peers',()=>{
 let now=0;const rtc=createRtcSessions({enabled:true,now:()=>now,capacity:1,closeMedia:()=>{}});
 const r={generation:1},a={lease:'first',rtcCapable:true},b={lease:'second',rtcCapable:true};
 const id=rtc.open(r,a,'v4:192.0.2.1').rtcID;
 assert.throws(()=>rtc.open(r,b,'v4:192.0.2.1'),{code:'rtc_capacity'});
 rtc.offer(r,a,{rtcID:id,sdp:'v=0'});rtc.answer(r,a,{rtcID:id,sdp:'v=0'});
 rtc.stats(r,a,{rtcID:id,stats:{state:'connected',sampleAgeMs:0}},'host');
 rtc.stats(r,a,{rtcID:id,stats:{state:'connected',sampleAgeMs:0,firstFrameRendered:true}},'device');
 now=30001;rtc.cleanup();assert.equal(rtc.metrics().activeRtc,0);
 assert(rtc.open(r,b,'v4:192.0.2.1').rtcID);
 assert.throws(()=>validateRtcStats({state:'connected',sampleAgeMs:0,bytesReceived:Infinity}),{code:'invalid_rtc_stats'});
});
test('negotiating RTC slots are fair and stale cleanup cannot remove a replacement',()=>{
 const rtc=createRtcSessions({enabled:true,capacity:4,closeMedia:()=>{}}),r={generation:1};
 const a=Array.from({length:4},(_,i)=>({lease:`a${i}`,rtcCapable:true})),b={lease:'b',rtcCapable:true};
 const ids=a.map(s=>rtc.open(r,s,'v4:192.0.2.1').rtcID);
 const admitted=rtc.open(r,b,'v4:192.0.2.2');
 assert.equal(a[3].rtc,null);assert.equal(rtc.metrics().activeRtc,4);assert.equal(rtc.metrics().rtcPreempted,1);
 assert.throws(()=>rtc.open(r,a[3],'v4:192.0.2.1'),{code:'rtc_capacity'});
 rtc.stop(r,a[0],{rtcID:ids[0]});const replacement=rtc.open(r,a[3],'v4:192.0.2.1');
 assert.throws(()=>rtc.stop(r,a[3],{rtcID:ids[3]}),{code:'stale_rtc_attempt'});
 assert.equal(a[3].rtc.id,replacement.rtcID);assert.equal(b.rtc.id,admitted.rtcID);
 assert.equal(rtc.metrics().activeRtc,4);
});

test('stale or absent generation cannot open or disturb replacement RTC',async t=>{
 const f=await fixture(t);
 assert.equal((await f.call('/rtc/open',{},f.device.deviceToken)).error.code,'stale_generation');
 const id=(await f.peer('/rtc/open')).result.rtcID;
 assert.equal((await f.peer('/rtc/open',{generation:f.claim.generation+1})).error.code,'stale_generation');
 assert.equal((await f.peer('/rtc/poll',{rtcID:id})).status,200);
 assert.equal(f.relay.metrics().activeRtc,1);
});

test('first rendered device report survives cleanup before initial host heartbeat',()=>{
 let now=0;const rtc=createRtcSessions({enabled:true,now:()=>now,closeMedia(){}}),r={generation:1},s={lease:'first',rtcCapable:true};
 const {rtcID}=rtc.open(r,s,'v4:192.0.2.1');rtc.offer(r,s,{rtcID,sdp:'v=0'});rtc.answer(r,s,{rtcID,sdp:'v=0'});
 now=2000;rtc.stats(r,s,{rtcID,stats:{state:'connected',sampleAgeMs:0,firstFrameRendered:true}},'device');
 now=2500;rtc.cleanup();assert.equal(rtc.metrics().activeRtc,1);
 now=5000;rtc.stats(r,s,{rtcID,stats:{state:'connected',sampleAgeMs:0}},'host');
 for(now=10000;now<=45000;now+=5000){
  rtc.stats(r,s,{rtcID,stats:{state:'connected',sampleAgeMs:0}},'host');
  rtc.stats(r,s,{rtcID,stats:{state:'connected',sampleAgeMs:0,firstFrameRendered:true}},'device');rtc.cleanup();assert.equal(rtc.metrics().activeRtc,1);
 }
 now=80001;rtc.cleanup();assert.equal(rtc.metrics().activeRtc,0);
});
test('continuing device reports cannot extend missing initial host heartbeat grace',()=>{
 let now=0;const rtc=createRtcSessions({enabled:true,now:()=>now,closeMedia(){}}),r={generation:1},s={lease:'missing',rtcCapable:true};
 const {rtcID}=rtc.open(r,s,'v4:192.0.2.1');rtc.offer(r,s,{rtcID,sdp:'v=0'});rtc.answer(r,s,{rtcID,sdp:'v=0'});
 for(now=0;now<=30000;now+=5000){rtc.stats(r,s,{rtcID,stats:{state:'connected',sampleAgeMs:0,firstFrameRendered:true}},'device');rtc.cleanup();assert.equal(rtc.metrics().activeRtc,1);}
 now=30001;rtc.cleanup();assert.equal(rtc.metrics().activeRtc,0);
});

test('ICE credentials are authenticated, device-scoped and absent from agent status/persistence',async t=>{
 const f=await fixture(t,true,()=>createIceIssuer({turnUrls:['turn:fixture.invalid'],secret:'fixture-only-secret-1234567890123',deviceIds:['fixture']})('fixture'));
 assert.equal((await f.call('/rtc/open',{generation:f.claim.generation})).status,401);
 assert.equal((await f.call('/rtc/open',{generation:f.claim.generation},f.claim.agentToken)).status,401);
 const opened=await f.peer('/rtc/open'),host=await f.host('/rtc/poll');
 assert.deepEqual(opened.result.iceServers,host.result.iceServers);
 const credential=opened.result.iceServers[0].credential;
 assert(!JSON.stringify(await f.call('/agent/status',{},f.claim.agentToken)).includes(credential));
 assert(!readFileSync(join(f.dir,'devices.json'),'utf8').includes(credential));
 await f.peer('/rtc/close',{rtcID:opened.result.rtcID});
 const next=await f.peer('/rtc/open');assert.equal(next.result.iceServers[0].username.split(':')[1],opened.result.iceServers[0].username.split(':')[1]);
});

test('credential issuance is rate limited for a paired receiver',async t=>{
 const f=await fixture(t);
 for(let i=0;i<6;i++){
  const opened=await f.peer('/rtc/open');assert.equal(opened.ok,true);
  await f.host('/rtc/poll');
  await f.peer('/rtc/close',{rtcID:opened.result.rtcID});await f.host('/rtc/poll');
 }
 assert.equal((await f.peer('/rtc/open')).status,429);
 f.advance(60001);assert.equal((await f.peer('/rtc/open')).ok,true);
});
