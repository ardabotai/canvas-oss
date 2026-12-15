import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createDisplayRelay} from '../server.mjs';
const secret=()=>randomBytes(32).toString('base64url');
async function fixture(t,opts={}){const dir=mkdtempSync(join(tmpdir(),'nova-display-'));let clock=1000000;const relay=createDisplayRelay({directory:dir,origin:'https://nova.example',now:()=>clock,operationMS:500,pollMS:50,...opts});await new Promise(r=>relay.server.listen(0,'127.0.0.1',r));t.after(async()=>{await relay.close();rmSync(dir,{recursive:true,force:true});});const base='http://127.0.0.1:'+relay.server.address().port;
 const call=async(path,body={},token,headers={})=>{const res=await fetch(base+'/display'+path,{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{}),...headers},body:JSON.stringify(body)});return {status:res.status,...await res.json()};};
 const device=(await call('/register',{installationKey:secret()})).result;const session=await call('/session',{},device.deviceToken);const claimKey=secret();const claim=(await call('/claim',{code:session.pairing.code,claimKey,computer:'chosen-host'})).result;
 return {relay,base,call,device,session,claim,claimKey,dir,advance:n=>clock+=n};}
test('rotates unclaimed codes, preserves claimed sessions, requires explicit computer',async t=>{const f=await fixture(t);const x=(await f.call('/register',{installationKey:secret()})).result;const s=await f.call('/session',{},x.deviceToken);assert.equal((await f.call('/claim',{code:s.pairing.code,claimKey:secret()})).status,400);f.advance(600001);assert.equal((await f.call('/claim',{code:s.pairing.code,claimKey:secret(),computer:'host'})).status,410);const next=await f.call('/session',{},x.deviceToken);assert.notEqual(next.pairing.code,s.pairing.code);assert.equal((await f.call('/session',{},f.device.deviceToken)).paired,true);});
test('idempotent claim, private durable credentials, session revocation isolates roles',async t=>{const f=await fixture(t);const repeat=await f.call('/claim',{code:f.session.pairing.code,claimKey:f.claimKey,computer:'chosen-host'});assert.equal(repeat.result.agentToken,f.claim.agentToken);assert.equal((await f.call('/claim',{code:f.session.pairing.code,claimKey:secret(),computer:'host'})).status,409);assert.equal((await f.call('/reset',{},f.claim.agentToken)).status,401);assert.equal((await f.call('/agent/status',{},f.device.deviceToken)).status,401);const saved=readFileSync(join(f.dir,'devices.json'),'utf8');assert(!saved.includes(f.claim.agentToken));assert(!saved.includes(f.device.deviceToken));await f.call('/reset',{},f.device.deviceToken);assert.equal((await f.call('/agent/status',{},f.claim.agentToken)).status,401);assert.equal((await f.call('/host/open',{instance:secret()},f.claim.hostToken)).status,401);assert.notEqual((await f.call('/session',{},f.device.deviceToken)).pairing.code,f.session.pairing.code);});
test('outbound command delivery and lease fencing',async t=>{const f=await fixture(t),lease=secret(),h={'x-nova-host-lease':lease};assert.equal((await f.call('/host/open',{instance:lease},f.claim.hostToken)).ok,true);assert.equal((await f.call('/host/open',{instance:secret()},f.claim.hostToken)).status,409);await f.call('/host/ready',{},f.claim.hostToken,h);const pending=f.call('/control/get_canvas',{},f.claim.agentToken);const poll=await fetch(f.base+'/display/host/next',{headers:{authorization:'Bearer '+f.claim.hostToken,...h}});const cmd=(await poll.json()).result;assert.equal(cmd.name,'get_canvas');await f.call('/host/result',{id:cmd.id,result:{ok:true,result:{revision:2}}},f.claim.hostToken,h);assert.equal((await pending).result.revision,2);assert.equal((await f.call('/host/result',{id:cmd.id,result:{ok:true}},f.claim.hostToken,h)).status,409);assert.equal((await f.call('/control/discover',{},f.claim.agentToken)).status,400);});
test('media passes through cloud, reset terminates it and old credentials',async t=>{const f=await fixture(t),lease=secret(),h={'x-nova-host-lease':lease};await f.call('/host/open',{instance:lease},f.claim.hostToken);await f.call('/host/ready',{},f.claim.hostToken,h);
 const ac=new AbortController();const viewing=fetch(f.base+'/display/media',{headers:{authorization:'Bearer '+f.device.deviceToken},signal:ac.signal});const next=await fetch(f.base+'/display/host/next',{headers:{authorization:'Bearer '+f.claim.hostToken,...h}});const stream=(await next.json()).result;assert.equal(stream.type,'stream');
 let write;const chunks=new ReadableStream({start(c){write=c;}});const up=fetch(f.base+'/display/host/media',{method:'POST',headers:{authorization:'Bearer '+f.claim.hostToken,'content-type':'video/webm','x-nova-stream-id':stream.streamID,...h},body:chunks,duplex:'half'}).catch(()=>null);write.enqueue(new Uint8Array([0x1a,0x45,0xdf,0xa3]));const response=await viewing;assert.equal(response.status,200);const reader=response.body.getReader();assert.deepEqual(Array.from((await reader.read()).value),[0x1a,0x45,0xdf,0xa3]);await f.call('/reset',{},f.device.deviceToken);await assert.rejects(reader.read());try{write.close();}catch{}ac.abort();await up;
 assert.equal((await f.call('/control/get_canvas',{},f.claim.agentToken)).status,401);
});
test('disconnect fails uncertain delivered actions without replay; rejects browser origins',async t=>{const f=await fixture(t),lease=secret(),h={'x-nova-host-lease':lease};await f.call('/host/open',{instance:lease},f.claim.hostToken);await f.call('/host/ready',{},f.claim.hostToken,h);const pending=f.call('/control/create_component',{},f.claim.agentToken);const next=await fetch(f.base+'/display/host/next',{headers:{authorization:'Bearer '+f.claim.hostToken,...h}});const cmd=(await next.json()).result;await f.call('/reset',{},f.device.deviceToken);assert.equal((await pending).error.code,'unknown_outcome');assert.equal((await f.call('/host/result',{id:cmd.id,result:{ok:true}},f.claim.hostToken,h)).status,401);assert.equal((await f.call('/session',{},f.device.deviceToken,{origin:'https://evil.test'})).status,403);});

test('durable claims survive relay restart and host reacquires the lease',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'nova-display-restart-'));let relay;
 t.after(async()=>{if(relay)await relay.close();rmSync(dir,{recursive:true,force:true});});
 const open=async()=>{relay=createDisplayRelay({directory:dir,pollMS:50});await new Promise(r=>relay.server.listen(0,'127.0.0.1',r));return 'http://127.0.0.1:'+relay.server.address().port;};
 let base=await open();const call=async(path,body,token)=>{const r=await fetch(base+'/display'+path,{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});return r.json();};
 const device=(await call('/register',{installationKey:secret()})).result;
 const session=await call('/session',{},device.deviceToken);
 const claim=(await call('/claim',{code:session.pairing.code,claimKey:secret(),computer:'selected'})).result;
 const instance=secret();await call('/host/open',{instance},claim.hostToken);
 const pending=fetch(base+'/display/host/next',{headers:{authorization:'Bearer '+claim.hostToken,'x-nova-host-lease':instance}});
 await new Promise(r=>setTimeout(r,10));await relay.close();
 const ended=await pending;assert.equal(ended.status,409);assert.equal((await ended.json()).error.code,'host_lease_lost');
 relay=null;base=await open();
 assert.equal((await call('/session',{},device.deviceToken)).paired,true);
 assert.equal((await call('/agent/status',{},claim.agentToken)).ready,false);
 assert.equal((await call('/host/open',{instance:secret()},claim.hostToken)).ok,true);
});
test('two displays keep independent pairing, host queues and revocation',async t=>{
 const f=await fixture(t);
 const other=(await f.call('/register',{installationKey:secret()})).result;
 const pairing=await f.call('/session',{},other.deviceToken);
 const grant=(await f.call('/claim',{code:pairing.pairing.code,claimKey:secret(),computer:'other-selected-host'})).result;
 assert.notEqual(grant.agentToken,f.claim.agentToken);
 const lease=secret(),headers={'x-nova-host-lease':lease};
 await f.call('/host/open',{instance:lease},grant.hostToken);
 await f.call('/host/ready',{},grant.hostToken,headers);
 await f.call('/reset',{},f.device.deviceToken);
 assert.equal((await f.call('/agent/status',{},f.claim.agentToken)).status,401);
 assert.equal((await f.call('/agent/status',{},grant.agentToken)).ready,true);
 const pending=f.call('/control/browser',{action:'inspect'},grant.agentToken);
 const poll=await fetch(f.base+'/display/host/next',{headers:{authorization:'Bearer '+grant.hostToken,...headers}});
 const cmd=(await poll.json()).result;assert.equal(cmd.name,'browser');assert.equal(cmd.args.action,'inspect');
 await f.call('/host/result',{id:cmd.id,result:{ok:true,result:{title:'other screen'}}},grant.hostToken,headers);
 assert.equal((await pending).result.title,'other screen');
});

const display=(width,height,dpr=1)=>({container:{width,height},viewport:{width,height},screen:{width,height},devicePixelRatio:dpr,suggestedBackingStore:{width:Math.round(width*dpr),height:Math.round(height*dpr)},physicalDpi:null});
test('viewport reports update the owned host, coalesce, replay after reconnect and fence stale acknowledgements',async t=>{
 const f=await fixture(t),d=display(960,504,2),portrait=display(504,960,2);
 assert.equal((await f.call('/session',{display:d},f.claim.agentToken)).status,401);
 assert.equal((await f.call('/session',{display:d},f.device.deviceToken)).display.container.height,504);
 const reconnect=await f.call('/claim',{code:f.session.pairing.code,claimKey:f.claimKey,computer:'chosen-host'});
 assert.equal(reconnect.result.display,null,'agent must not see target metrics as applied before host acknowledgement');
 assert.deepEqual(reconnect.result.targetDisplay,d);
 const lease=secret(),h={'x-nova-host-lease':lease};
 assert.deepEqual((await f.call('/host/open',{instance:lease},f.claim.hostToken)).display,d);
 await f.call('/host/ready',{},f.claim.hostToken,h);
 assert.equal((await f.call('/agent/status',{},f.claim.agentToken)).display,null);
 await f.call('/session',{display:display(800,600)},f.device.deviceToken);
 await f.call('/session',{display:portrait},f.device.deviceToken);
 const next=async()=> (await (await fetch(f.base+'/display/host/next',{headers:{authorization:'Bearer '+f.claim.hostToken,...h}})).json()).result;
 assert.deepEqual((await next()).display,portrait);
 assert.equal((await f.call('/host/display',{display:d},f.claim.hostToken,h)).error.code,'stale_display');
 await f.call('/host/display',{display:portrait},f.claim.hostToken,h);
 assert.deepEqual((await f.call('/agent/status',{},f.claim.agentToken)).display,portrait);
 // An unchanged heartbeat must not add a display event. Every idle still carries it.
 await f.call('/session',{display:portrait},f.device.deviceToken);
 assert.equal((await next()).type,'idle');
 await f.call('/host/close',{},f.claim.hostToken,h);
 assert.equal((await f.call('/agent/status',{},f.claim.agentToken)).display,null);
 assert.deepEqual((await f.call('/host/open',{instance:lease},f.claim.hostToken)).display,portrait);
 const other=(await f.call('/register',{installationKey:secret()})).result;
 await f.call('/session',{display:d},other.deviceToken);
 assert.deepEqual((await next()).display,portrait);
});
test('invalid or oversized measurements cannot resize the browser; legacy heartbeats retain metrics',async t=>{
 const f=await fixture(t),d=display(1280,720,1.5);
 await f.call('/session',{display:d},f.device.deviceToken);
 for(const bad of [display(0,720),display(20000,720),display(1280,720,9),{...d,viewport:{width:1920,height:1080}},{...d,suggestedBackingStore:{width:1,height:1}}])assert.equal((await f.call('/session',{display:bad},f.device.deviceToken)).error.code,'invalid_display');
 assert.deepEqual((await f.call('/session',{},f.device.deviceToken)).display,d);
});

test('receiver health is authenticated, bounded, ages and fences reset/reconnect',async t=>{
 const f=await fixture(t);const health={protocol:1,generation:1,appVersion:'1.10-canvas',appVersionCode:11,playing:true,sampleAgeMs:20,renderedFrames:15,droppedFrames:1,lastRenderProgressAgeMs:10};
 assert.equal((await f.call('/session',{receiver:health},f.claim.agentToken)).status,401);
 await f.call('/session',{receiver:{...health,privateValue:'must-not-escape'}},f.device.deviceToken);
 let status=await f.call('/agent/status',{},f.claim.agentToken);assert.equal(status.protocol,1);assert.equal(status.receiver.renderedFrames,15);assert.equal(status.receiver.privateValue,undefined);assert.equal(status.receiverReportAgeMs,20);
 f.advance(1000);status=await f.call('/agent/status',{},f.claim.agentToken);assert.equal(status.receiverReportAgeMs,1020);
 // Legacy heartbeat does not invent or freshen measurements.
 await f.call('/session',{},f.device.deviceToken);assert.equal((await f.call('/agent/status',{},f.claim.agentToken)).receiverReportAgeMs,1020);
 for(const receiver of [{...health,renderedFrames:-1},{...health,appVersion:'token / url'},{...health,sampleAgeMs:86400001},{...health,lastRenderProgressAgeMs:-1}]) assert.equal((await f.call('/session',{receiver},f.device.deviceToken)).status,400);
 await f.call('/session',{receiver:{...health,generation:2,renderedFrames:99}},f.device.deviceToken);assert.equal((await f.call('/agent/status',{},f.claim.agentToken)).receiver.renderedFrames,15);
 const lease=secret(),headers={'x-nova-host-lease':lease};await f.call('/host/open',{instance:lease},f.claim.hostToken);await f.call('/host/close',{},f.claim.hostToken,headers);assert.equal((await f.call('/agent/status',{},f.claim.agentToken)).receiver,null);
 const other=(await f.call('/register',{installationKey:secret()})).result;await f.call('/session',{receiver:health},other.deviceToken);assert.equal((await f.call('/agent/status',{},f.claim.agentToken)).receiver,null);
});

test('media admission bounds waiting viewers and releases capacity on cancellation',async t=>{
 const f=await fixture(t,{mediaCapacity:1});
 const other=(await f.call('/register',{installationKey:secret()})).result;
 const session=await f.call('/session',{},other.deviceToken);
 const grant=(await f.call('/claim',{code:session.pairing.code,claimKey:secret(),computer:'second fixture'})).result;
 for(const hostToken of [f.claim.hostToken,grant.hostToken]){const instance=secret();await f.call('/host/open',{instance},hostToken);await f.call('/host/ready',{},hostToken,{'x-nova-host-lease':instance});}
 const ac=new AbortController();const first=fetch(f.base+'/display/media',{headers:{authorization:'Bearer '+f.device.deviceToken},signal:ac.signal}).catch(()=>null);
 for(let i=0;i<20&&f.relay.metrics().activeMedia!==1;i++)await new Promise(r=>setTimeout(r,5));
 assert.equal(f.relay.metrics().activeMedia,1);
 const denied=await fetch(f.base+'/display/media',{headers:{authorization:'Bearer '+other.deviceToken}});assert.equal(denied.status,503);assert.equal((await denied.json()).error.code,'media_capacity');
 assert.equal(f.relay.metrics().mediaRejected,1);ac.abort();await first;
 for(let i=0;i<20&&f.relay.metrics().activeMedia!==0;i++)await new Promise(r=>setTimeout(r,5));
 assert.equal(f.relay.metrics().activeMedia,0);assert.equal(f.relay.metrics().peakActiveMedia,1);
 // A fresh viewer is admitted after cleanup, rather than permanently consuming capacity.
 const next=new AbortController();const retry=fetch(f.base+'/display/media',{headers:{authorization:'Bearer '+other.deviceToken},signal:next.signal}).catch(()=>null);
 for(let i=0;i<20&&f.relay.metrics().activeMedia!==1;i++)await new Promise(r=>setTimeout(r,5));
 assert.equal(f.relay.metrics().activeMedia,1);next.abort();await retry;
});
