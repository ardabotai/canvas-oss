import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDisplayRelay} from '../server.mjs';
const token=()=>randomBytes(32).toString('base64url');
async function fixture(t,{operationMS=2000}={}){
 const directory=mkdtempSync(join(tmpdir(),'canvas-private-relay-'));let clock=1000000;
 const relay=createDisplayRelay({directory,origin:'https://phone.example',now:()=>clock,operationMS,pollMS:30,leaseMS:100000000});
 await new Promise(r=>relay.server.listen(0,'127.0.0.1',r));
 t.after(async()=>{await relay.close();rmSync(directory,{recursive:true,force:true});});
 const base='http://127.0.0.1:'+relay.server.address().port;
 async function call(path,data={},auth,headers={}){
  const response=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json',...(auth?{authorization:'Bearer '+auth}:{}),...headers},body:JSON.stringify(data),signal:AbortSignal.timeout(4000)});
  return {status:response.status,cookie:response.headers.get('set-cookie'),...(await response.json())};
 }
 const device=(await call('/display/register',{installationKey:token()})).result;
 const pairing=await call('/display/session',{},device.deviceToken);
 const pair=(await call('/display/claim',{code:pairing.pairing.code,claimKey:token(),computer:'synthetic-host'})).result;
 const lease=token();
 await call('/display/host/open',{instance:lease},pair.hostToken);
 const host=(path,data={})=>call('/display/host/'+path,data,pair.hostToken,{'x-nova-host-lease':lease});
 await host('ready',{});
 const agent=(name,data={})=>call('/display/control/'+name,data,pair.agentToken);
 const phone=(id,action,data={},cookie='',origin='https://phone.example')=>call('/display/private/'+id+'/'+action,data,null,{origin,cookie});
 await host('private/next');
 async function issue(){const r=await agent('request_control');assert.equal(r.status,200);const u=new URL(r.result.url);return {id:u.pathname.split('/').at(-1),token:u.hash.slice(1),url:r.result.url};}
 async function next(){for(let i=0;i<20;i++){const r=await host('private/next');assert.equal(r.status,200);if(r.result.type!=='idle')return r.result;}throw Error('no private command');}
 async function complete(pending,result={ok:true}){const command=await next();assert.equal((await host('private/result',{id:command.id,result})).status,200);return {command,response:await pending};}
 async function start(){const ticket=await issue();const out=await complete(phone(ticket.id,'claim',{token:ticket.token}));assert.equal(out.command.action,'begin');assert.equal(out.response.status,200);return {...ticket,cookie:out.response.cookie.split(';')[0]};}
 const normalNext=()=>fetch(base+'/display/host/next',{headers:{authorization:'Bearer '+pair.hostToken,'x-nova-host-lease':lease}}).then(r=>r.json());
 return {relay,base,directory,call,host,agent,phone,device,pair,issue,next,complete,start,normalNext,advance:ms=>clock+=ms};
}

test('single-use phone flow isolates typed input and screenshots from ordinary queues and persistence',async t=>{
 const f=await fixture(t),ticket=await f.issue();
 for(let i=0;i<2;i++){const r=await fetch(f.base+'/display/private/'+ticket.id);assert.equal(r.status,200);const html=await r.text();assert.ok(!html.includes(ticket.token));}
 assert.equal((await f.phone(ticket.id,'claim',{token:ticket.token},'', 'https://evil.example')).status,403);
 const {response}=await f.complete(f.phone(ticket.id,'claim',{token:ticket.token}));
 assert.match(response.cookie,/HttpOnly; SameSite=Strict/);assert.match(response.cookie,/Secure/);
 const cookie=response.cookie.split(';')[0];
 assert.equal((await f.phone(ticket.id,'claim',{token:ticket.token})).status,401);
 assert.equal((await f.phone(ticket.id,'check',{},cookie)).status,200);
 assert.equal((await f.phone(ticket.id,'check',{},'privateControl='+token())).status,401);
 for(const name of ['browser','execute_script','disconnect_canvas','request_control'])assert.equal((await f.agent(name)).error.code,'private_control_active');
 const value='synthetic-private-password';
 const typed=await f.complete(f.phone(ticket.id,'input',{action:'text',text:value},cookie));
 assert.deepEqual(typed.command.args,{action:'text',text:value});assert.equal(typed.command.type,'private');assert.equal(typed.response.ok,true);
 assert.equal((await f.normalNext()).result.type,'idle');
 // No private text ever enters durable device records.
 assert.ok(!readFileSync(join(f.directory,'devices.json'),'utf8').includes(value));
 const imageRequest=fetch(f.base+'/display/private/'+ticket.id+'/frame',{headers:{cookie}});
 const frame=await f.next();assert.equal(frame.action,'frame');
 await f.host('private/result',{id:frame.id,result:{ok:true,jpeg:Buffer.from([255,216,255,217]).toString('base64')}});
 const image=await imageRequest;assert.equal(image.headers.get('content-type'),'image/jpeg');assert.equal((await image.arrayBuffer()).byteLength,4);
 const done=f.phone(ticket.id,'done',{},cookie),command=await f.next();assert.equal(command.action,'done');
 assert.equal((await f.agent('browser')).error.code,'private_control_active');
 await f.host('private/result',{id:command.id,result:{ok:true,secret:'must-not-echo'}});
 assert.deepEqual((await done).ok,true);
 assert.equal((await f.phone(ticket.id,'check',{},cookie)).status,401);
 assert.equal((await f.agent('request_control')).status,200);
});

test('claim rejects outstanding normal operations; expiry stays blocked until cancel acknowledgment',async t=>{
 const f=await fixture(t),ticket=await f.issue();
 const normal=f.agent('get_canvas');
 await new Promise(r=>setTimeout(r,20));
 assert.equal((await f.phone(ticket.id,'claim',{token:ticket.token})).error.code,'renderer_busy');
 // Let the ordinary operation time out rather than delivering it.
 await normal;
 const {response}=await f.complete(f.phone(ticket.id,'claim',{token:ticket.token}));const cookie=response.cookie.split(';')[0];
 f.advance(300000);
 assert.equal((await f.agent('browser')).error.code,'private_control_active');
 const cancel=await f.next();assert.equal(cancel.action,'cancel');
 assert.equal((await f.phone(ticket.id,'check',{},cookie)).status,401);
 assert.equal((await f.agent('request_control')).error.code,'private_control_active');
 await f.host('private/result',{id:cancel.id,result:{ok:true}});
 assert.equal((await f.agent('request_control')).status,200);
});

test('uncertain begin times out fail closed and stale results cannot bypass cancellation',async t=>{
 const f=await fixture(t,{operationMS:100}),ticket=await f.issue();
 const pending=f.phone(ticket.id,'claim',{token:ticket.token}),begin=await f.next();
 assert.equal((await pending).status,504);
 assert.equal((await f.agent('browser')).error.code,'private_control_active');
 assert.equal((await f.host('private/result',{id:begin.id,result:{ok:true}})).status,409);
 const cancel=await f.next();assert.equal(cancel.action,'cancel');
 await f.host('private/result',{id:cancel.id,result:{ok:true}});
 assert.equal((await f.agent('request_control')).status,200);
});

test('reset revokes grants and host results; failed sidecar results never expose error text',async t=>{
 const f=await fixture(t),session=await f.start();
 const pending=f.phone(session.id,'input',{action:'text',text:'synthetic'},session.cookie),command=await f.next();
 await f.host('private/result',{id:command.id,result:{ok:false,error:'sensitive internal detail'}});
 assert.equal((await pending).error.code,'private_operation_failed');
 assert.equal((await f.agent('browser')).error.code,'private_control_active');
 await f.call('/display/reset',{},f.device.deviceToken);
 assert.equal((await f.phone(session.id,'check',{},session.cookie)).status,401);
 assert.equal((await f.host('private/result',{id:command.id,result:{ok:true}})).status,401);
});

test('private input queue is bounded, unknown operations denied, and only one frame is outstanding',async t=>{
 const f=await fixture(t),s=await f.start();
 assert.equal((await f.phone(s.id,'input',{action:'eval',text:'secret'},s.cookie)).status,400);
 assert.equal((await f.phone(s.id,'input',{action:'text',text:'x'.repeat(4097)},s.cookie)).status,400);
 const pending=[];const commands=[];
 for(let i=0;i<4;i++){
  pending.push(f.phone(s.id,'input',{action:'text',text:'synthetic-'+i},s.cookie));commands.push(await f.next());
 }
 assert.equal((await f.phone(s.id,'input',{action:'text',text:'overflow'},s.cookie)).status,429);
 for(const c of commands)await f.host('private/result',{id:c.id,result:{ok:true}});
 for(const p of pending)assert.equal((await p).status,200);
 const frame=fetch(f.base+'/display/private/'+s.id+'/frame',{headers:{cookie:s.cookie}}),command=await f.next();
 assert.equal((await fetch(f.base+'/display/private/'+s.id+'/frame',{headers:{cookie:s.cookie}})).status,429);
 assert.equal((await f.host('private/result',{id:command.id,result:{ok:true,jpeg:'not jpeg'}})).status,400);
 await f.host('private/result',{id:command.id,result:{ok:true,jpeg:Buffer.from([255,216,255,217]).toString('base64')}});
 assert.equal((await frame).status,200);
});

test('sidecar availability expires independently, and shutdown settles pending private operations',async t=>{
 const f=await fixture(t);
 f.advance(30000);
 assert.equal((await f.agent('request_control')).error.code,'private_host_unavailable');
 await f.host('private/next');
 const s=await f.start(),pending=f.phone(s.id,'input',{action:'text',text:'synthetic'},s.cookie);
 await f.next();
 await f.relay.close();
 const result=await pending;
 assert.equal(result.error.code,'private_session_revoked');
});


test('Done queues behind an in-flight frame and stays blocked until host teardown confirms',async t=>{
 const f=await fixture(t),s=await f.start();
 const frame=fetch(f.base+'/display/private/'+s.id+'/frame',{headers:{cookie:s.cookie}}),capture=await f.next();
 const done=f.phone(s.id,'done',{},s.cookie);
 await new Promise(r=>setTimeout(r,20));
 assert.equal((await f.phone(s.id,'input',{action:'key',key:'Enter'},s.cookie)).status,401);
 assert.equal((await f.agent('browser')).error.code,'private_control_active');
 await f.host('private/result',{id:capture.id,result:{ok:true,jpeg:Buffer.from([255,216,255,217]).toString('base64')}});
 assert.equal((await frame).status,200);
 const finish=await f.next();assert.equal(finish.action,'done');
 await f.host('private/result',{id:finish.id,result:{ok:true}});
 assert.equal((await done).status,200);
 assert.equal((await f.agent('request_control')).status,200);
});

test('out-of-order teardown fences old requests before a new session can start',async t=>{
 const f=await fixture(t,{operationMS:250}),s=await f.start();
 const oldFrame=fetch(f.base+'/display/private/'+s.id+'/frame',{headers:{cookie:s.cookie}}),capture=await f.next();
 const done=f.phone(s.id,'done',{},s.cookie),finish=await f.next();
 await f.host('private/result',{id:finish.id,result:{ok:true}});
 assert.equal((await done).status,200);
 assert.equal((await oldFrame).status,409);
 const next=await f.start();
 assert.equal((await f.host('private/result',{id:capture.id,result:{ok:true,jpeg:'/9j/2Q=='}})).status,409);
 await new Promise(r=>setTimeout(r,300));
 assert.equal((await f.phone(next.id,'check',{},next.cookie)).status,200);
});

test('aborted frame read retains cookie for reload while late frame reply is fenced',async t=>{
 const f=await fixture(t),s=await f.start(),abort=new AbortController();
 const frame=fetch(f.base+'/display/private/'+s.id+'/frame',{headers:{cookie:s.cookie},signal:abort.signal});
 const command=await f.next();assert.equal(command.action,'frame');
 const rejected=assert.rejects(frame,{name:'AbortError'});abort.abort();await rejected;
 await new Promise(r=>setTimeout(r,20));
 assert.equal((await f.phone(s.id,'check',{},s.cookie)).status,200);
 const stale=await f.host('private/result',{id:command.id,result:{ok:true,jpeg:'/9j/2Q=='}});
 assert.equal(stale.error.code,'private_result_stale');
 assert.equal((await f.host('private/next')).result.type,'idle');
 const again=fetch(f.base+'/display/private/'+s.id+'/frame',{headers:{cookie:s.cookie}}),next=await f.next();
 await f.host('private/result',{id:next.id,result:{ok:true,jpeg:'/9j/2Q=='}});
 assert.equal((await again).status,200);
 assert.equal((await f.agent('browser')).error.code,'private_control_active');
});

test('aborted mutation still cancels and blocks until host teardown confirms',async t=>{
 const f=await fixture(t),s=await f.start(),abort=new AbortController();
 const pending=fetch(f.base+'/display/private/'+s.id+'/input',{method:'POST',headers:{'content-type':'application/json',origin:'https://phone.example',cookie:s.cookie},body:JSON.stringify({action:'text',text:'synthetic'}),signal:abort.signal});
 const input=await f.next();assert.equal(input.action,'input');
 const rejected=assert.rejects(pending,{name:'AbortError'});abort.abort();await rejected;
 const cancel=await f.next();assert.equal(cancel.action,'cancel');
 assert.equal((await f.phone(s.id,'check',{},s.cookie)).status,401);
 assert.equal((await f.agent('browser')).error.code,'private_control_active');
 await f.host('private/result',{id:cancel.id,result:{ok:true}});
 assert.equal((await f.agent('request_control')).status,200);
});
