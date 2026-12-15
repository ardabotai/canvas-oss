import { randomUUID } from 'node:crypto';
import { createPrivateControl } from './private-control.mjs';
import { privateControlHTML } from './private-control-ui.mjs';

const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };
const exact = (value, keys) => { if (Object.keys(value).some(k => !keys.includes(k))) fail(400, 'private_request_invalid'); };
const sameBinding = (a,b) => a.deviceID === b.deviceID && a.generation === b.generation && a.lease === b.lease;
const reply = (res,status,data,type='application/json') => {
  if (!res || res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type':type, 'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer', 'X-Content-Type-Options':'nosniff' });
  res.end(type === 'application/json' ? JSON.stringify(data) : data);
};
const error = (res,code='private_operation_failed',status=409) => reply(res,status,{ok:false,error:{code}});

// Independent queue: private input/screenshots never enter ordinary control,
// persisted records, status diagnostics or operation history.
export function createPrivateControlBridge({ now=Date.now, origin, body, operationMS=15000, pollMS=20000, capacity=1000 }) {
  const grants=createPrivateControl({now,capacity}), hosts=new Map();
  async function read(req,limit){
    let timer;
    try{return await Promise.race([body(req,limit),new Promise((_,reject)=>{
      timer=setTimeout(()=>{reject(Object.assign(new Error('private_body_timeout'),{status:408,code:'private_body_timeout'}));req.destroy();},10000);timer.unref();
    })]);}finally{clearTimeout(timer);}
  }
  const binding=(r,s)=>({deviceID:r.id,generation:r.generation,lease:s.lease});
  function current(r,s) {
    const b=binding(r,s); let h=hosts.get(r.id);
    if(h&&!sameBinding(h.binding,b)){ dispose(h); hosts.delete(r.id); h=null; }
    if(!h){h={binding:b,seen:null,poll:null,queue:[],pending:new Map(),session:null};hosts.set(r.id,h);}
    return h;
  }
  function dispose(h) {
    grants.revoke(h.binding);
    if(h.poll){clearTimeout(h.poll.timer);reply(h.poll.res,409,{ok:false,error:{code:'private_session_revoked'}});h.poll=null;}
    for(const p of h.pending.values()){clearTimeout(p.timer);error(p.res,'private_session_revoked');}
    h.pending.clear();h.queue=[];h.session=null;
  }
  function deliver(h) {
    if(!h.poll)return;
    while(h.queue.length){const item=h.queue.shift(),p=h.pending.get(item.id);if(!p)continue;
      const poll=h.poll;h.poll=null;clearTimeout(poll.timer);p.delivered=true;
      reply(poll.res,200,{ok:true,result:item});return;
    }
  }
  function finishSession(h){
    grants.finish(h.binding);
    for(const p of h.pending.values()){clearTimeout(p.timer);error(p.res,'private_session_ended');}
    h.pending.clear();h.queue=[];h.session=null;
  }
  function enqueue(h,action,args,res,complete) {
    // Reserve one closing slot so screenshot/input traffic cannot starve Done.
    if(h.pending.size>=(action==='done'||action==='cancel'?5:4))fail(429,'private_queue_full');
    const id=randomUUID(),sessionID=h.session.id;
    const p={id,action,res,complete,delivered:false,sessionID};
    p.timer=setTimeout(()=>{
      if(h.pending.get(id)!==p)return;
      h.pending.delete(id);h.queue=h.queue.filter(q=>q.id!==id);
      error(res,'private_operation_timeout',504);
      cancel(h);
    },Math.min(operationMS,20000));p.timer.unref();
    h.pending.set(id,p);h.queue.push({type:'private',id,sessionID,action,args});
    if(res)res.on('close',()=>{
      if(!res.writableEnded&&h.pending.get(id)===p){
        clearTimeout(p.timer);h.pending.delete(id);h.queue=h.queue.filter(q=>q.id!==id);
        // Reload/aborted screenshots have no mutation to unwind. Drop the
        // read and reject late replies, retaining the browser session cookie.
        if(action!=='frame')cancel(h);
      }
    });
    deliver(h);
  }
  function cancel(h) {
    if(!h.session)return;
    grants.revoke(h.binding);h.session.teardown=true;h.session.cancelling=true;
    // Fence all prior replies before giving teardown priority.
    for(const [id,p] of h.pending){if(p.action==='cancel')continue;clearTimeout(p.timer);h.pending.delete(id);error(p.res,'private_session_ending');}
    h.queue=h.queue.filter(q=>h.pending.has(q.id));
    if(![...h.pending.values()].some(p=>p.action==='cancel'))
      enqueue(h,'cancel',{},null,()=>finishSession(h));
  }
  function expire(h) {
    if(!h.session)return;
    if(h.session.expiresAt<=now()){
      if(h.session.active)cancel(h);
      else {grants.revoke(h.binding);h.session=null;}
    } else if(h.session.cancelling)cancel(h);
  }
  function issue(r,s) {
    const h=current(r,s);expire(h);
    if(h.seen===null||now()-h.seen>=30000)fail(503,'private_host_unavailable');
    if(h.session)fail(409,'private_control_busy');
    const ticket=grants.issue(h.binding);
    h.session={id:ticket.id,active:false,expiresAt:ticket.expiresAt,teardown:false};
    return {url:origin+'/display/private/'+ticket.id+'#'+ticket.token,expiresAt:ticket.expiresAt};
  }
  async function hostRequest(req,res,path,r,s) {
    const h=current(r,s);expire(h);
    if(path.endsWith('/next')){
      const b=await read(req,1024);exact(b,[]);
      if(hosts.get(r.id)!==h||!sameBinding(binding(r,s),h.binding))fail(409,'private_result_stale');
      h.seen=now();
      if(h.poll)fail(409,'private_poll_active');
      const poll={res};h.poll=poll;
      poll.timer=setTimeout(()=>{if(h.poll===poll){h.poll=null;reply(res,200,{ok:true,result:{type:'idle'}});}},Math.min(pollMS,20000));poll.timer.unref();
      res.on('close',()=>{clearTimeout(poll.timer);if(h.poll===poll)h.poll=null;});deliver(h);return;
    }
    const b=await read(req,2800000);exact(b,['id','result']);
    if(hosts.get(r.id)!==h||!sameBinding(binding(r,s),h.binding))fail(409,'private_result_stale');
    expire(h);
    const p=h.pending.get(b.id);
    if(!p||!p.delivered||!h.session||h.session.id!==p.sessionID)fail(409,'private_result_stale');
    const result=b.result;
    if(!result||typeof result!=='object'||Array.isArray(result)||typeof result.ok!=='boolean')fail(400,'private_result_invalid');
    let jpeg;
    if(result.ok&&p.action==='frame'){
      if(typeof result.jpeg!=='string'||result.jpeg.length>2796204||result.jpeg.length%4!==0||!/^[A-Za-z0-9+/]*={0,2}$/.test(result.jpeg))fail(400,'private_frame_invalid');
      jpeg=Buffer.from(result.jpeg,'base64');
      if(jpeg.length>2097152||jpeg.length<4||jpeg[0]!==255||jpeg[1]!==216||jpeg.toString('base64')!==result.jpeg)fail(400,'private_frame_invalid');
    }
    clearTimeout(p.timer);h.pending.delete(p.id);
    if(!result.ok){error(p.res);cancel(h);}
    else if(p.action==='frame')reply(p.res,200,jpeg,'image/jpeg');
    else {p.complete?.();reply(p.res,200,{ok:true});}
    reply(res,200,{ok:true});
  }
  async function phoneRequest(req,res,path,records,state,limited,online) {
    const match=/^\/display\/private\/([a-f0-9-]{36})(?:\/(claim|check|frame|input|done|cancel))?$/.exec(path);
    if(!match)fail(404,'not_found');
    const [,id,action]=match;
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const configured=new URL(origin).origin;
    if((req.headers.origin&&req.headers.origin!==configured)||
      (req.method==='POST'&&req.headers.origin!==configured)||
      (req.headers['sec-fetch-site']&&!['same-origin','none'].includes(req.headers['sec-fetch-site'])))fail(403,'private_origin_denied');
    limited(req,'private-ip',1200);
    if(!action&&req.method==='GET')return reply(res,200,privateControlHTML('/display/private/'+id),'text/html; charset=utf-8');
    const info=grants.inspect(id),r=info&&records.find(r=>r.id===info.binding.deviceID);
    if(!r)fail(401,'private_control_invalid');
    const s=state(r),h=current(r,s);expire(h);
    if(!h.session||h.session.id!==id||h.session.teardown)fail(401,'private_control_invalid');
    const b=req.method==='POST'?await read(req,8192):{};
    // Recheck after receiving a possibly slow body: lease/expiry can change.
    if(!sameBinding(binding(r,s),h.binding)||hosts.get(r.id)!==h||h.session?.id!==id||h.session.teardown)fail(401,'private_control_invalid');
    if(action==='claim'&&req.method==='POST'){
      exact(b,['token']);
      if(!online(s))fail(503,'renderer_offline');
      if(s.pending.size!==0)fail(409,'renderer_busy');
      if(h.seen===null||now()-h.seen>=30000)fail(503,'private_host_unavailable');
      const grant=grants.claim(id,b.token,binding(r,s));h.session.active=true;h.session.expiresAt=grant.expiresAt;
      enqueue(h,'begin',{},res,()=>res.setHeader('Set-Cookie','privateControl='+grant.key+'; HttpOnly; SameSite=Strict; Path=/display/private/'+id+'; Max-Age=300'+(configured.startsWith('https:')?'; Secure':'')));
      return;
    }
    const cookie=(req.headers.cookie||'').split(/;\s*/).find(c=>c.startsWith('privateControl='))?.slice(15);
    grants.validate(id,cookie,binding(r,s));
    if(action==='check'&&req.method==='POST'){exact(b,[]);return reply(res,200,{ok:true});}
    if(action==='frame'&&req.method==='GET'){
      if([...h.pending.values()].some(p=>p.action==='frame'))fail(429,'private_frame_busy');
      return enqueue(h,'frame',{},res);
    }
    if(action==='input'&&req.method==='POST'){
      exact(b,['action','x','y','text','key','delta']);
      const valid=b.action==='tap'?Number.isFinite(b.x)&&b.x>=0&&b.x<=1&&Number.isFinite(b.y)&&b.y>=0&&b.y<=1:
        b.action==='text'?typeof b.text==='string'&&b.text.length<=4096:
        b.action==='key'?['Tab','Enter','Backspace','ArrowLeft','ArrowRight'].includes(b.key):
        b.action==='scroll'?Number.isFinite(b.delta)&&Math.abs(b.delta)<=1080:false;
      if(!valid)fail(400,'private_input_invalid');return enqueue(h,'input',b,res);
    }
    if((action==='done'||action==='cancel')&&req.method==='POST'){
      exact(b,[]);
      h.session.teardown=true;
      return enqueue(h,action,{},res,()=>{finishSession(h);res.setHeader('Set-Cookie','privateControl=; HttpOnly; SameSite=Strict; Path=/display/private/'+id+'; Max-Age=0'+(configured.startsWith('https:')?'; Secure':''));});
    }
    fail(404,'not_found');
  }
  return {
    issue,hostRequest,phoneRequest,
    blocked(r,s){const h=hosts.get(r.id);if(!h)return false;if(!sameBinding(h.binding,binding(r,s)))return false;expire(h);return !!h.session?.active;},
    revoke(r){const h=hosts.get(r.id);if(h){dispose(h);hosts.delete(r.id);}},
    cleanup(){for(const h of hosts.values())expire(h);grants.cleanup();},
    close(){for(const h of hosts.values())dispose(h);hosts.clear();},
  };
}
