import test from 'node:test';
import assert from 'node:assert/strict';
import {request,createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDisplayRelay} from '../server.mjs';
import {networkPrincipal,admissionVictim} from '../principal.mjs';
const secret=()=>randomBytes(32).toString('base64url');
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function until(check){for(let i=0;i<100;i++){if(check())return;await pause(5);}assert(check());}

test('network principals canonicalize IPv4, mapped IPv6 and IPv6 /64; no header-shaped identities',()=>{
 assert.equal(networkPrincipal('192.0.2.1'),networkPrincipal('::ffff:192.0.2.1'));
 assert.equal(networkPrincipal('192.0.2.1'),networkPrincipal('0:0:0:0:0:ffff:c000:201'));
 assert.equal(networkPrincipal('2001:db8:1:2::1'),networkPrincipal('2001:0DB8:0001:0002:ffff:eeee:dddd:cccc'));
 assert.notEqual(networkPrincipal('2001:db8:1:2::1'),networkPrincipal('2001:db8:1:3::1'));
 for(const value of [null,[], 'unknown','192.0.2.1, 192.0.2.2','192.0.2.1:80','[::1]','fe80::1%eth0'])assert.equal(networkPrincipal(value),null);
 const slots=[{principal:'a',sequence:1},{principal:'a',sequence:2},{principal:'b',sequence:3}];
 assert.equal(admissionVictim(slots,'c'),slots[1]);
 assert.equal(admissionVictim(slots,'b'),undefined,'balanced requester cannot churn another network');
 assert.equal(admissionVictim(slots,'a'),undefined);
});
async function fixture(t,options={}){
 const directory=mkdtempSync(join(tmpdir(),'canvas-admission-'));
 let offset=0;const relay=createDisplayRelay({directory,pollMS:100,now:()=>Date.now()+offset,...options});
 await new Promise(r=>relay.server.listen(0,'127.0.0.1',r));
 const port=relay.server.address().port,resources=[];
 function req(path,{method='POST',body={},token,source='127.0.0.2',headers={}}={}){
  return request({host:'127.0.0.1',port,path:'/display'+path,method,localAddress:source,agent:false,headers:{...(method==='POST'?{'content-type':'application/json'}:{}),...(token?{authorization:'Bearer '+token}:{}),...headers}});
 }
 async function call(path,body={},token,source='127.0.0.2',headers={}){
  return new Promise((resolve,reject)=>{const r=req(path,{body,token,source,headers});r.on('error',reject);r.on('response',res=>{let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve({status:res.statusCode,...JSON.parse(text)}));});r.end(JSON.stringify(body));});
 }
 async function register(source='127.0.0.2'){
  const d=await call('/register',{installationKey:secret()},undefined,source);assert.equal(d.status,200);
  const device=d.result,session=await call('/session',{},device.deviceToken,source);
  const c=await call('/claim',{code:session.pairing.code,claimKey:secret(),computer:'isolated adversarial fixture'},undefined,source);assert.equal(c.status,200);
  return {...device,...c.result,source,lease:secret()};
 }
 async function ready(g,rtcCapable=false){const h={'x-nova-host-lease':g.lease};assert.equal((await call('/host/open',{instance:g.lease},g.hostToken,g.source)).status,200);assert.equal((await call('/host/ready',{rtcCapable},g.hostToken,g.source,h)).status,200);}
 function view(g,headers={}){
  const r=req('/media',{method:'GET',token:g.deviceToken,source:g.source,headers});resources.push(r);
  const seen={r,ended:false,bytes:0,status:null};
  seen.result=new Promise(resolve=>{r.on('error',()=>{seen.ended=true;resolve(seen);});r.on('response',res=>{seen.status=res.statusCode;seen.response=res;res.on('data',b=>seen.bytes+=b.length);res.on('end',()=>{seen.ended=true;resolve(seen);});res.on('error',()=>{seen.ended=true;resolve(seen);});});});r.end();return seen;
 }
 async function upload(g){
  const command=await new Promise((resolve,reject)=>{const r=req('/host/next',{method:'GET',token:g.hostToken,source:g.source,headers:{'x-nova-host-lease':g.lease}});r.on('error',reject);r.on('response',res=>{let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve(JSON.parse(text).result));});r.end();});
  assert.equal(command.type,'stream');const r=req('/host/media',{token:g.hostToken,source:g.source,headers:{'x-nova-host-lease':g.lease,'x-nova-stream-id':command.streamID,'content-type':'video/webm'}});r.on('error',()=>{});r.on('response',res=>res.resume());resources.push(r);r.write(Buffer.from([0x1a,0x45,0xdf,0xa3]));return r;
 }
 t.after(async()=>{for(const r of resources)r.destroy();await relay.close();rmSync(directory,{recursive:true,force:true});});
 return {port,relay,call,register,ready,view,upload,advance:()=>{offset+=60001;}};
}
test('64 self-claimed devices cannot monopolize media against a distinct observed network',async t=>{
 const f=await fixture(t),attack=[];
 // Advance only fixture registration time; open all leases after setup.
 for(let i=0;i<65;i++){if(i&&i%10===0)f.advance();attack.push(await f.register());}
 const legitimate=await f.register('127.0.0.3');
 for(const g of [...attack,legitimate])await f.ready(g);
 const viewers=[];
 for(const g of attack.slice(0,64)){const v=f.view(g);viewers.push(v);await f.upload(g);await until(()=>v.bytes===4);}
 assert.equal(f.relay.metrics().activeMedia,64,'one NAT borrows the entire idle pool');
 const denied=f.view(attack[64],{'x-nova-client-ip':'198.51.100.99'});await denied.result;assert.equal(denied.status,503,'spoofed header must not create a principal');
 const admitted=f.view(legitimate);await f.upload(legitimate);await until(()=>admitted.bytes===4&&viewers[63].ended);
 assert.equal(f.relay.metrics().activeMedia,64);assert.equal(f.relay.metrics().mediaPreempted,1);
 assert(viewers.slice(0,63).every(v=>!v.ended),'only newest donor stream is reclaimed');
 const retry=f.view(attack[63]);await retry.result;assert.equal(retry.status,503);assert.equal(admitted.ended,false);
 // Release another old slot, then re-admit the evicted device. Its prior close
 // callbacks must not tear down this new generation or double-release capacity.
 await f.call('/reset',{},attack[0].deviceToken);await until(()=>f.relay.metrics().activeMedia===63);
 const replacement=f.view(attack[63]);await f.upload(attack[63]);await until(()=>replacement.bytes===4);
 viewers[63].r.destroy();await pause(30);
 assert.equal(replacement.ended,false);assert.equal(f.relay.metrics().activeMedia,64);
 assert.equal(f.relay.metrics().peakActiveMedia,64);
});
test('pending viewers share the same fair admission budget and cancellation releases once',async t=>{
 const f=await fixture(t,{mediaCapacity:4}),a=[];
 for(let i=0;i<4;i++)a.push(await f.register());const b=await f.register('127.0.0.3');
 for(const g of [...a,b])await f.ready(g);
 const waiting=[];for(const g of a){waiting.push(f.view(g));await until(()=>f.relay.metrics().activeMedia===waiting.length);}
 const other=f.view(b);await until(()=>waiting[3].ended&&f.relay.metrics().mediaPreempted===1);
 assert.equal(f.relay.metrics().activeMedia,4);assert(waiting.slice(0,3).every(v=>!v.ended));
 other.r.destroy();await until(()=>f.relay.metrics().activeMedia===3);other.r.destroy();await pause(20);assert.equal(f.relay.metrics().activeMedia,3);
});
test('default rate limits ignore spoofed IP headers; trusted private ingress validates header values',async t=>{
 const f=await fixture(t);
 for(let i=0;i<10;i++)assert.equal((await f.call('/register',{installationKey:secret()},undefined,'127.0.0.2',{'x-nova-client-ip':`198.51.100.${i}`})).status,200);
 assert.equal((await f.call('/register',{installationKey:secret()},undefined,'127.0.0.2',{'x-nova-client-ip':'203.0.113.1'})).status,429);
 const trusted=await fixture(t,{trustProxy:true});
 assert.equal((await trusted.call('/register',{installationKey:secret()},undefined,'127.0.0.2',{'x-nova-client-ip':'not-an-ip'})).status,400);
 for(let i=0;i<10;i++)assert.equal((await trusted.call('/register',{installationKey:secret()},undefined,'127.0.0.2',{'x-nova-client-ip':'::ffff:192.0.2.1'})).status,200);
 assert.equal((await trusted.call('/register',{installationKey:secret()},undefined,'127.0.0.2',{'x-nova-client-ip':'192.0.2.1'})).status,429);
 assert.equal((await trusted.call('/register',{installationKey:secret()},undefined,'127.0.0.2',{'x-nova-client-ip':'192.0.2.2'})).status,200);
});

test('private ingress overwrites spoofed client headers from actual TCP peer addresses',async t=>{
 const f=await fixture(t,{trustProxy:true});
 const proxy=createServer((incoming,outgoing)=>{
  const upstream=request({host:'127.0.0.1',port:f.port,path:incoming.url,method:incoming.method,headers:{...incoming.headers,'x-nova-client-ip':incoming.socket.remoteAddress}},res=>{outgoing.writeHead(res.statusCode,res.headers);res.pipe(outgoing);});
  upstream.on('error',()=>outgoing.destroy());incoming.pipe(upstream);
 });
 await new Promise(r=>proxy.listen(0,'127.0.0.1',r));
 t.after(async()=>{proxy.closeAllConnections();await new Promise(r=>proxy.close(r));});
 const through=(source,spoof)=>new Promise((resolve,reject)=>{
  const r=request({host:'127.0.0.1',port:proxy.address().port,path:'/display/register',method:'POST',localAddress:source,agent:false,headers:{'content-type':'application/json','x-nova-client-ip':spoof}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});
  r.on('error',reject);r.end(JSON.stringify({installationKey:secret()}));
 });
 for(let i=0;i<10;i++)assert.equal(await through('127.0.0.2',`198.51.100.${i}`),200);
 assert.equal(await through('127.0.0.2','203.0.113.1'),429);
 assert.equal(await through('127.0.0.3','127.0.0.2'),200,'distinct observed source stays distinct despite malicious header');
});

test('self-claimed connected RTC attempts cannot monopolize capacity against an observed peer network',async t=>{
 const f=await fixture(t,{webrtcEnabled:true}),attack=[];
 for(let i=0;i<65;i++){if(i&&i%10===0)f.advance();attack.push(await f.register());}
 const legitimate=await f.register('127.0.0.3');
 for(const g of [...attack,legitimate])await f.ready(g,true);
 const peer=(g,path,body={},headers={})=>f.call('/rtc'+path,path==='/open'?{generation:1,...body}:body,g.deviceToken,g.source,headers);
 const host=(g,path,body={})=>f.call('/host/rtc'+path,body,g.hostToken,g.source,{'x-nova-host-lease':g.lease});
 async function connected(g){
  const opened=await peer(g,'/open');assert.equal(opened.status,200);const rtcID=opened.result.rtcID;
  assert.equal((await host(g,'/offer',{rtcID,sdp:'v=0'})).status,200);
  assert.equal((await peer(g,'/answer',{rtcID,sdp:'v=0'})).status,200);
  await host(g,'/stats',{rtcID,stats:{state:'connected',sampleAgeMs:0}});
  await peer(g,'/stats',{rtcID,stats:{state:'connected',sampleAgeMs:0,firstFrameRendered:true}});
  return rtcID;
 }
 const ids=[];for(const g of attack.slice(0,64))ids.push(await connected(g));
 assert.equal(f.relay.metrics().activeRtc,64,'NAT may borrow all idle RTC slots');
 assert.equal((await peer(attack[64],'/open',{}, {'x-nova-client-ip':'203.0.113.5'})).error.code,'rtc_capacity');
 const legitimateID=await connected(legitimate);
 assert.equal(f.relay.metrics().activeRtc,64);assert.equal(f.relay.metrics().rtcPreempted,1);
 assert.equal((await host(attack[63],'/poll')).result.type,'rtc_stop');
 assert.equal((await peer(attack[63],'/poll',{rtcID:ids[63]})).error.code,'stale_rtc_attempt');
 assert.equal((await peer(attack[63],'/open')).error.code,'rtc_capacity');
 assert.equal((await peer(legitimate,'/poll',{rtcID:legitimateID})).status,200);
 await f.call('/reset',{},attack[0].deviceToken,attack[0].source);
 const replacement=await connected(attack[63]);assert.notEqual(replacement,ids[63]);
 assert.equal((await peer(attack[63],'/close',{rtcID:ids[63]})).error.code,'stale_rtc_attempt');
 assert.equal((await peer(attack[63],'/poll',{rtcID:replacement})).status,200);
 assert.equal(f.relay.metrics().activeRtc,64);
});
