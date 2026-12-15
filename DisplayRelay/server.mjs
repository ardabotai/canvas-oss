import {createPrivateControlBridge} from './private-control-bridge.mjs';
import {forwardMedia} from './forwarding.mjs';
import {networkPrincipal,admissionVictim} from './principal.mjs';
import {createRtcSessions} from './rtc.mjs';
import {iceIssuerFromEnv} from './ice.mjs';
import {createServer} from 'node:http';
import {randomBytes,randomUUID,createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,renameSync,existsSync,createReadStream,statSync,chmodSync} from 'node:fs';
import {join,resolve} from 'node:path';

const secret=()=>randomBytes(32).toString('base64url');
const hash=s=>createHash('sha256').update(s).digest('hex');
const TOKEN=/^[A-Za-z0-9_-]{43}$/;
const COMMANDS=new Set('browser get_canvas get_console read_component prepare_draft read_draft screenshot_draft update_draft publish_draft discard_draft queue_component get_operation cancel_operation set_agent_status create_component update_component delete_component navigate set_component_data execute_script render inspect click fill select'.split(' '));
const fail=(status,code)=>{throw Object.assign(new Error(code),{status,code});};
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
function send(res,status,value,type='application/json'){
 if(res.destroyed||res.writableEnded)return;
 res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'});
 res.end(type==='application/json'?JSON.stringify(value):value);
}
async function body(req,limit=350000){
 if(!req.headers['content-type']?.startsWith('application/json'))fail(400,'json_required');
 let size=0;const chunks=[];for await(const c of req){size+=c.length;if(size>limit)fail(413,'body_too_large');chunks.push(c);}
 try{const v=JSON.parse(Buffer.concat(chunks));if(!v||Array.isArray(v)||typeof v!=='object')fail(400,'invalid_json');return v;}catch{fail(400,'invalid_json');}
}
// Same shape/units as Web/lib/display.ts. Reject unbounded or inconsistent
// device input before it reaches Chrome's device metrics API.
export function validateDisplay(d){
 const size=v=>v&&Number.isInteger(v.width)&&Number.isInteger(v.height)&&v.width>0&&v.height>0&&v.width<=16384&&v.height<=16384;
 if(!d||!size(d.container)||!size(d.viewport)||!size(d.screen)||!size(d.suggestedBackingStore)||!Number.isFinite(d.devicePixelRatio)||d.devicePixelRatio<0.25||d.devicePixelRatio>8||d.physicalDpi!==null||d.container.width!==d.viewport.width||d.container.height!==d.viewport.height||d.suggestedBackingStore.width!==Math.round(d.container.width*d.devicePixelRatio)||d.suggestedBackingStore.height!==Math.round(d.container.height*d.devicePixelRatio))fail(400,'invalid_display');
 const copy=v=>({width:v.width,height:v.height});
 return {container:copy(d.container),viewport:copy(d.viewport),screen:copy(d.screen),devicePixelRatio:d.devicePixelRatio,suggestedBackingStore:copy(d.suggestedBackingStore),physicalDpi:null};
}
// Receiver health is credential-free, bounded and session-generation fenced.
export function validateReceiverHealth(h){
 const integer=(v,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(v)&&v>=0&&v<=max;
 if(!h||Array.isArray(h)||!integer(h.protocol,1000)||!integer(h.generation)||!integer(h.appVersionCode,2147483647)||typeof h.appVersion!=='string'||!/^[A-Za-z0-9._+-]{1,64}$/.test(h.appVersion)||typeof h.playing!=='boolean'||!integer(h.sampleAgeMs,86400000)||!integer(h.renderedFrames)||!integer(h.droppedFrames)||(h.lastRenderProgressAgeMs!==null&&!integer(h.lastRenderProgressAgeMs,86400000)))fail(400,'invalid_receiver_health');
 return {protocol:h.protocol,generation:h.generation,appVersion:h.appVersion,appVersionCode:h.appVersionCode,playing:h.playing,sampleAgeMs:h.sampleAgeMs,renderedFrames:h.renderedFrames,droppedFrames:h.droppedFrames,lastRenderProgressAgeMs:h.lastRenderProgressAgeMs};
}
export function createDisplayRelay({directory,origin='https://canvas.ardabot.ai',now=Date.now,pairMS=600000,operationMS=55000,pollMS=20000,leaseMS=90000,clientDirectory,capacity=1000,mediaCapacity=64,mediaStallMS=2000,webrtcEnabled=false,iceIssuer,trustProxy=false}={}){
 if(typeof trustProxy!=='boolean')throw Error('invalid_proxy_trust');
 if(!Number.isInteger(mediaCapacity)||mediaCapacity<1||mediaCapacity>10000||!Number.isInteger(mediaStallMS)||mediaStallMS<1||mediaStallMS>15000)throw Error('invalid_media_limits');
 const metrics={activeMedia:0,peakActiveMedia:0,bytesForwarded:0,backpressurePauses:0,slowConsumerDisconnects:0,mediaRejected:0,mediaPreempted:0,mediaEnded:0,mediaErrors:0,maxWritableBytes:0};
 mkdirSync(directory,{recursive:true,mode:0o700});chmodSync(directory,0o700);
 const file=join(directory,'devices.json'),keyfile=join(directory,'master.key');
 if(!existsSync(keyfile))writeFileSync(keyfile,secret(),{mode:0o600,flag:'wx'});
 const key=readFileSync(keyfile,'utf8').trim();if(!TOKEN.test(key))throw Error('invalid_master_key');
 const derive=(...parts)=>createHmac('sha256',key).update(JSON.stringify(parts)).digest('base64url');
 let records=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):[];
 if(!Array.isArray(records))throw Error('invalid_device_state');
 const live=new Map(),rates=new Map();let mediaSequence=0;
 const privateControl=createPrivateControlBridge({now,origin,body,operationMS,pollMS,capacity});
 const rtc=createRtcSessions({enabled:webrtcEnabled,now,capacity:mediaCapacity,closeMedia,iceIssuer});
 function persist(){const tmp=file+'.tmp';writeFileSync(tmp,JSON.stringify(records),{mode:0o600});renameSync(tmp,file);}
 function state(r){if(!live.has(r.id))live.set(r.id,{queue:[],pending:new Map(),poll:null,lease:null,lastSeen:0,media:null,ready:false});return live.get(r.id);}
 function rotate(r){r.pairNonce=secret();r.expires=now()+pairMS;persist();}
 const code=r=>'dsp_'+derive('pair',r.id,r.generation,r.pairNonce);
 function refresh(r){if(!r.agentHash&&r.expires<=now())rotate(r);}
 const bearer=req=>/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization||'')?.[1];
 function authenticate(req,role){const token=bearer(req);if(!token)fail(401,'unauthorized');const h=hash(token);const r=records.find(r=>same(r[role+'Hash'],h));if(!r)fail(401,'unauthorized');return r;}
 function principal(req){const forwarded=trustProxy?req.headers['x-nova-client-ip']:undefined;const ip=forwarded===undefined?req.socket.remoteAddress:forwarded;const value=networkPrincipal(ip);if(!value)fail(400,'invalid_client_address');return value;}
 function limited(req,scope,maximum){const ip=principal(req);const k=scope+':'+ip;let b=rates.get(k);if(!b||b.until<now()){if(rates.size>5000)rates.clear();b={n:0,until:now()+60000};rates.set(k,b);}if(++b.n>maximum)fail(429,'rate_limit');}
 function releaseMedia(s,m){if(s.media!==m)return;s.media=null;metrics.activeMedia--;s.queue=s.queue.filter(c=>c.streamID!==m.id);clearTimeout(m.timer);}
 function closeMedia(s,reason='session_closed'){const m=s.media;if(!m)return;if(m.forward){m.forward.close(reason);return;}releaseMedia(s,m);m.upload?.destroy();m.response.destroy();}
 // Anonymous device tokens are not admission principals. Idle capacity is borrowable,
 // but a saturated network cannot exclude a less-represented observed network.
 function admitMedia(requester){
  if(metrics.activeMedia<mediaCapacity)return;
  const slots=[];
  for(const s of live.values())if(s.media)slots.push({s,principal:s.media.principal,sequence:s.media.sequence});
  const donor=admissionVictim(slots,requester);
  if(!donor){metrics.mediaRejected++;fail(503,'media_capacity');}
  closeMedia(donor.s,'fair_share');metrics.mediaPreempted++;
 }
 function revokeRuntime(r,revoked=true){privateControl.revoke(r);const s=state(r);rtc.close(s,'revoked',false);s.rtcQueue=[];s.rtcCapable=false;closeMedia(s);if(s.poll){send(s.poll,revoked?401:409,{ok:false,error:{code:revoked?'session_revoked':'host_lease_lost'}});s.poll=null;}for(const p of s.pending.values()){clearTimeout(p.timer);send(p.response,409,{ok:false,error:{code:p.delivered?'unknown_outcome':'session_revoked'}});}s.pending.clear();s.queue=[];s.lease=null;s.ready=false;s.lastSeen=0;s.appliedDisplay=null;s.receiver=null;s.receiverSeenAt=null;}
 function deliver(s){if(!s.poll||!s.queue.length)return;const res=s.poll;s.poll=null;const item=s.queue.shift();if(item.type==='control'){const p=s.pending.get(item.id);if(!p)return deliver(s);p.delivered=true;}send(res,200,{ok:true,result:{...item,display:s.display||null}});}
 function enqueue(s,item){if(s.queue.length>=16)fail(503,'host_queue_full');s.queue.push(item);deliver(s);}
 function online(s){return s.ready&&s.lease&&now()-s.lastSeen<leaseMS;}
 function host(req,r){const s=state(r);const lease=req.headers['x-nova-host-lease'];if(!s.lease||!same(lease,s.lease))fail(409,'host_lease_lost');s.lastSeen=now();return s;}
 const server=createServer({maxHeaderSize:16384},async(req,res)=>{
  try{
   const url=new URL(req.url,'http://local');const path=url.pathname;
   if(url.search)fail(403,'browser_requests_denied');
   if(path.startsWith('/display/private/'))return await privateControl.phoneRequest(req,res,path,records,state,limited,online);
   if(req.headers.origin)fail(403,'browser_requests_denied');
   if(req.method==='POST'&&['/display/host/private/next','/display/host/private/result'].includes(path)){
    const r=authenticate(req,'host'),s=state(r);
    if(!s.lease||!same(req.headers['x-nova-host-lease'],s.lease))fail(409,'host_lease_lost');
    return await privateControl.hostRequest(req,res,path,r,s);
   }
   if(req.method==='GET'&&path==='/display/healthz')return send(res,200,{ok:true,protocol:1});
   if(req.method==='GET'&&path==='/display/install.sh')return send(res,200,readFileSync(new URL('./install.sh',import.meta.url),'utf8'),'text/plain; charset=utf-8');
   if(req.method==='GET'&&/^\/display\/client\/(linux-x64|macos-arm64|macos-x64|windows-x64)\.sha256$/.test(path)){
    const target=path.split('/').at(-1).replace('.sha256','');const p=clientDirectory&&join(clientDirectory,'nova-cast-'+target);if(!p||!existsSync(p))fail(404,'binary_unavailable');return send(res,200,hash(readFileSync(p))+'\n','text/plain');
   }
   if(req.method==='GET'&&path==='/display/agent')return send(res,200,readFileSync(new URL('./SKILL.md',import.meta.url),'utf8'),'text/markdown; charset=utf-8');
   if(req.method==='GET'&&path==='/display/client/manifest.json'){
    const binaries=[];for(const target of ['linux-x64','macos-arm64','macos-x64','windows-x64']){const p=clientDirectory&&join(clientDirectory,'nova-cast-'+target);if(p&&existsSync(p)){binaries.push({target,url:origin+'/display/client/'+target,sha256:hash(readFileSync(p)),bytes:statSync(p).size});}}
    return send(res,200,{ok:true,protocol:1,binaries});
   }
   if(req.method==='GET'&&/^\/display\/client\/(linux-x64|macos-arm64|macos-x64|windows-x64)$/.test(path)){
    limited(req,'download',30);const target=path.split('/').at(-1);const p=clientDirectory&&join(clientDirectory,'nova-cast-'+target);if(!p||!existsSync(p))fail(404,'binary_unavailable');res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':statSync(p).size,'Cache-Control':'no-store'});const f=createReadStream(p);f.on('error',()=>res.destroy());res.on('close',()=>f.destroy());f.pipe(res);return;
   }
   if(req.method==='POST'&&path==='/display/register'){
    limited(req,'register',10);const b=await body(req,2048);if(!TOKEN.test(b.installationKey||''))fail(400,'invalid_installation_key');const h=hash(b.installationKey);let r=records.find(r=>same(r.installationHash,h));
    if(!r){if(records.length>=capacity)fail(503,'capacity');r={id:randomUUID(),installationHash:h,generation:1,pairNonce:secret(),expires:now()+pairMS};r.deviceHash=hash(derive('device',r.id,b.installationKey));records.push(r);persist();}
    return send(res,200,{ok:true,result:{deviceID:r.id,deviceToken:derive('device',r.id,b.installationKey)}});
   }
   if(req.method==='POST'&&path==='/display/session'){
    limited(req,'session-ip',3000);const r=authenticate(req,'device');limited(req,'session:'+r.id,120);const b=await body(req,4096);refresh(r);const s=state(r);
    if(b.receiver!==undefined){const health=validateReceiverHealth(b.receiver);if(health.generation===r.generation){s.receiver=health;s.receiverSeenAt=now();}}
    if(b.display!==undefined){const display=validateDisplay(b.display);if(JSON.stringify(display)!==JSON.stringify(s.display)){s.display=display;s.queue=s.queue.filter(c=>c.type!=='display');if(s.lease)enqueue(s,{type:'display',display});}}
    return send(res,200,{ok:true,paired:!!r.agentHash,ready:!!online(s),rtcAvailable:!!online(s)&&rtc.available(s),rtcProtocol:1,hostComputer:r.computer||null,generation:r.generation,display:s.display||null,pairing:r.agentHash?null:{url:origin+'/display/agent#'+code(r),code:code(r),expiresAt:r.expires}});
   }
   if(req.method==='POST'&&path==='/display/claim'){
    limited(req,'claim',30);const b=await body(req,4096);if(!TOKEN.test(b.claimKey||'')||typeof b.computer!=='string'||!b.computer.trim()||b.computer.length>128)fail(400,'selected_computer_required');
    const r=records.find(r=>same(code(r),b.code));if(!r)fail(404,'code_unknown');if(!r.agentHash&&r.expires<=now()){rotate(r);fail(410,'code_expired');}const claim=hash(b.claimKey);
    if(r.agentHash&&!same(r.claimHash,claim))fail(409,'already_claimed');if(r.agentHash&&r.computer!==b.computer.trim())fail(409,'computer_mismatch');
    const agentToken=derive('agent',r.id,r.generation,b.claimKey),hostToken=derive('host',r.id,r.generation,b.claimKey);
    r.claimHash=claim;r.agentHash=hash(agentToken);r.hostHash=hash(hostToken);r.computer=b.computer.trim();persist();
    return send(res,200,{ok:true,result:{deviceID:r.id,generation:r.generation,agentToken,hostToken,computer:r.computer,display:state(r).appliedDisplay||null,targetDisplay:state(r).display||null}});
   }
   if(req.method==='POST'&&path==='/display/reset'){
    const r=authenticate(req,'device');revokeRuntime(r);r.generation++;delete r.agentHash;delete r.hostHash;delete r.claimHash;delete r.computer;rotate(r);return send(res,200,{ok:true});
   }
   if(req.method==='POST'&&path==='/display/agent/status'){
    const r=authenticate(req,'agent'),s=state(r);return send(res,200,{ok:true,ready:!!online(s),computer:r.computer,deviceID:r.id,generation:r.generation,streaming:!!s.media?.upload,protocol:1,display:s.appliedDisplay||null,targetDisplay:s.display||null,receiver:s.receiver||null,receiverReportAgeMs:s.receiver?Math.max(0,now()-s.receiverSeenAt)+s.receiver.sampleAgeMs:null,forwarding:s.media?.forward?.snapshot()||null,rtc:rtc.summary(s),mediaTransport:s.rtc?.connected?'webrtc':s.media?.upload?'https':null,relayBytesForwarded:s.relayBytesForwarded||0});
   }
   if(req.method==='POST'&&path==='/display/host/open'){
    const r=authenticate(req,'host');const b=await body(req,4096);if(!TOKEN.test(b.instance||''))fail(400,'invalid_host_instance');const s=state(r);
    if(s.lease&&now()-s.lastSeen<leaseMS&&!same(s.lease,b.instance))fail(409,'host_already_connected');
    if(s.lease&&!same(s.lease,b.instance))revokeRuntime(r);
    s.lease=b.instance;s.lastSeen=now();s.ready=false;return send(res,200,{ok:true,display:s.display||null});
   }
   if(req.method==='POST'&&path==='/display/host/ready'){
    const r=authenticate(req,'host');const s=host(req,r);const readyBody=await body(req,4096);s.rtcCapable=readyBody.rtcCapable===true;s.ready=true;return send(res,200,{ok:true});
   }
   if(req.method==='POST'&&(path.startsWith('/display/rtc/')||path.startsWith('/display/host/rtc/'))){
    const isHost=path.startsWith('/display/host/'),r=authenticate(req,isHost?'host':'device'),s=isHost?host(req,r):state(r);
    if(!r.agentHash||!online(s))fail(409,'renderer_offline');
    const action=path.split('/').at(-1),b=await body(req,140000);let result;
    if(isHost&&action==='poll')result=rtc.hostPoll(s);
    else if(!isHost&&action==='open'){limited(req,'rtc-open:'+r.id,6);if(!Number.isSafeInteger(b.generation)||b.generation!==r.generation)fail(409,'stale_generation');result=rtc.open(r,s,principal(req));}
    else if(!isHost&&action==='poll')result=rtc.poll(r,s,b);
    else if(isHost&&action==='offer')rtc.offer(r,s,b);
    else if(!isHost&&action==='answer')rtc.answer(r,s,b);
    else if(action==='close')rtc.stop(r,s,b);
    else if(action==='stats')rtc.stats(r,s,b,isHost?'host':'device');
    else fail(404,'not_found');
    return send(res,200,{ok:true,...(result?{result}:{})});
   }
   if(req.method==='POST'&&path==='/display/host/display'){
    const r=authenticate(req,'host'),s=host(req,r),b=await body(req,4096),display=validateDisplay(b.display);
    if(JSON.stringify(display)!==JSON.stringify(s.display))fail(409,'stale_display');
    s.appliedDisplay=display;return send(res,200,{ok:true});
   }
   if(req.method==='POST'&&path==='/display/host/close'){
    const r=authenticate(req,'host');host(req,r);revokeRuntime(r);return send(res,200,{ok:true});
   }
   if(req.method==='GET'&&path==='/display/host/next'){
    const r=authenticate(req,'host'),s=host(req,r);if(s.poll)fail(409,'poll_already_active');s.poll=res;const timer=setTimeout(()=>{if(s.poll===res){s.poll=null;send(res,200,{ok:true,result:{type:'idle',display:s.display||null}});}},pollMS);res.on('close',()=>{clearTimeout(timer);if(s.poll===res)s.poll=null;});deliver(s);return;
   }
   if(req.method==='POST'&&path==='/display/host/stream_failed'){
    const r=authenticate(req,'host'),s=host(req,r),b=await body(req,4096);if(s.media?.id===b.streamID)closeMedia(s);return send(res,200,{ok:true});
   }
   if(req.method==='POST'&&path==='/display/host/result'){
    const r=authenticate(req,'host'),s=host(req,r);const b=await body(req,6500000);const p=s.pending.get(b.id);if(!p||p.generation!==r.generation||!p.delivered)fail(409,'stale_result');if(!b.result||typeof b.result!=='object')fail(400,'invalid_result');clearTimeout(p.timer);s.pending.delete(b.id);send(p.response,200,b.result);return send(res,200,{ok:true});
   }
   if(req.method==='POST'&&path.startsWith('/display/control/')){
    limited(req,'control',300);const r=authenticate(req,'agent'),s=state(r);const name=path.slice('/display/control/'.length);if(privateControl.blocked(r,s))fail(409,'private_control_active');if(name==='request_control'){const args=await body(req,1024);if(Object.keys(args).length)fail(400,'private_request_invalid');if(!online(s))fail(503,'renderer_offline');return send(res,200,{ok:true,result:privateControl.issue(r,s)});}if(name==='disconnect_canvas'){revokeRuntime(r);r.generation++;delete r.agentHash;delete r.hostHash;delete r.claimHash;delete r.computer;rotate(r);return send(res,200,{ok:true,result:{receipt:'disconnected'}});}if(!COMMANDS.has(name))fail(400,'unsupported_command');const args=await body(req);if(privateControl.blocked(r,s))fail(409,'private_control_active');if(!online(s))fail(503,'renderer_offline');if(s.pending.size>=8)fail(503,'too_many_operations');const id=randomUUID(),p={response:res,generation:r.generation,delivered:false};
    p.timer=setTimeout(()=>{s.pending.delete(id);s.queue=s.queue.filter(c=>c.id!==id);send(res,504,{ok:false,error:{code:p.delivered?'unknown_outcome':'renderer_unavailable'}});},operationMS);s.pending.set(id,p);
    res.on('close',()=>{if(s.pending.get(id)===p){clearTimeout(p.timer);s.pending.delete(id);s.queue=s.queue.filter(c=>c.id!==id);}});enqueue(s,{type:'control',id,name,args});return;
   }
   if(req.method==='GET'&&path==='/display/media'){
    const r=authenticate(req,'device'),s=state(r);if(!r.agentHash||!online(s))fail(409,'renderer_offline');if(s.media)fail(409,'viewer_already_connected');rtc.close(s,'fallback');if(s.queue.length>=16)fail(503,'host_queue_full');const network=principal(req);admitMedia(network);const id=randomUUID(),m={id,response:res,upload:null,generation:r.generation,principal:network,sequence:++mediaSequence};s.media=m;metrics.activeMedia++;metrics.peakActiveMedia=Math.max(metrics.peakActiveMedia,metrics.activeMedia);
    m.timer=setTimeout(()=>{if(s.media===m)closeMedia(s);},25000);res.on('close',()=>{if(s.media===m)closeMedia(s);});enqueue(s,{type:'stream',streamID:id});return;
   }
   if(req.method==='POST'&&path==='/display/host/media'){
    const r=authenticate(req,'host'),s=host(req,r),m=s.media;const id=req.headers['x-nova-stream-id'];if(!m||m.id!==id||m.upload||m.generation!==r.generation)fail(409,'stale_stream');if(req.headers['content-type']!=='video/webm')fail(400,'webm_required');m.upload=req;clearTimeout(m.timer);m.response.writeHead(200,{'Content-Type':'video/webm','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});m.response.flushHeaders();
    const uploadGone=()=>{if(s.media===m)closeMedia(s,'upload_response_closed');};
    res.on('close',uploadGone);
    m.forward=forwardMedia(req,m.response,{stallMS:mediaStallMS,onBytes:(bytes,buffered)=>{metrics.bytesForwarded+=bytes;s.relayBytesForwarded=(s.relayBytesForwarded||0)+bytes;metrics.maxWritableBytes=Math.max(metrics.maxWritableBytes,buffered);},onPause:()=>metrics.backpressurePauses++,onFinish:(reason,graceful)=>{
     res.off('close',uploadGone);releaseMedia(s,m);
     if(graceful){metrics.mediaEnded++;send(res,200,{ok:true});}
     else {metrics.mediaErrors++;if(reason==='backpressure_timeout')metrics.slowConsumerDisconnects++;res.destroy();}
    }});return;
   }
   fail(404,'not_found');
  }catch(e){if(!res.headersSent)send(res,e.status||500,{ok:false,error:{code:e.code||'request_failed'}});else res.destroy();}
 });
 server.requestTimeout=0;server.headersTimeout=10000;server.keepAliveTimeout=5000;
 const privateCleanup=setInterval(()=>privateControl.cleanup(),1000);privateCleanup.unref();
 const cleanup=setInterval(()=>{rtc.cleanup();for(const r of records){const s=live.get(r.id);if(s?.lease&&now()-s.lastSeen>leaseMS)revokeRuntime(r,false);}},5000);cleanup.unref();
 const close=()=>{clearInterval(privateCleanup);privateControl.close();clearInterval(cleanup);for(const r of records)revokeRuntime(r,false);server.closeAllConnections();return new Promise(done=>server.close(done));};
 return {server,close,metrics:()=>({...metrics,mediaCapacity,...rtc.metrics()})};
}
if(process.argv[1]&&resolve(process.argv[1])===new URL(import.meta.url).pathname){
 const relay=createDisplayRelay({directory:process.env.NOVA_DISPLAY_STATE_DIR||'/var/lib/nova-display',origin:process.env.NOVA_PUBLIC_ORIGIN||'https://canvas.ardabot.ai',clientDirectory:process.env.NOVA_DISPLAY_CLIENT_DIR,mediaCapacity:Number(process.env.NOVA_DISPLAY_MEDIA_CAPACITY||64),webrtcEnabled:process.env.NOVA_DISPLAY_WEBRTC==='1',iceIssuer:iceIssuerFromEnv(),trustProxy:process.env.NOVA_DISPLAY_TRUST_PROXY==='true'});
 relay.server.listen(Number(process.env.PORT||3050),process.env.HOST||'127.0.0.1');
 for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>void relay.close().then(()=>process.exit(0)));
}
