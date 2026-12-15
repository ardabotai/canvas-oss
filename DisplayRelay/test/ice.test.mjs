import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {createIceIssuer,iceIssuerFromEnv,iceUrl} from '../ice.mjs';
import {createRtcSessions} from '../rtc.mjs';
test('ICE defaults remain offline and malformed operator config fails closed without echoes',()=>{
 assert.deepEqual(createIceIssuer()(),{iceServers:[],expiresAt:null,iceTransportPolicy:'all'});
 for(const options of [{turnUrls:['turn:relay.example']},{stunUrls:['https://secret@example']},{stunUrls:['stun:host:0']},{turnUrls:['turns:host?transport=udp'],secret:'s'.repeat(32)},{stunUrls:Array(5).fill('stun:host')},{ttlSeconds:0}])
  assert.throws(()=>createIceIssuer(options),{message:'invalid_ice_configuration'});
 assert.throws(()=>iceIssuerFromEnv({NOVA_DISPLAY_STUN_URLS:'secret-not-json'}),{message:'invalid_ice_configuration'});
 assert(iceUrl('turns:relay.example:5349?transport=tcp',true));
 assert(iceUrl('stun:[2001:db8::1]:3478',false));
});
test('TURN REST credentials expire, share an opaque per-device quota identity and never contain device identity',()=>{
 let now=1000000;const secret='fixture-secret-not-production-12345';
 const issue=createIceIssuer({stunUrls:['stun:stun.example'],turnUrls:['turn:turn.example:3478?transport=udp'],secret,deviceIds:['fixture','other-device'],now:()=>now});
 const a=issue('fixture'),b=issue('fixture'),server=a.iceServers[1];
 assert.equal(a.expiresAt,4600000);assert(server.username.startsWith('4600:'));
 assert.equal(server.credential,createHmac('sha1',secret).update(server.username).digest('base64'));
 assert.equal(server.username,b.iceServers[1].username);
 assert(!server.username.includes('fixture'));
 assert.notEqual(server.username.split(':')[1],issue('other-device').iceServers[1].username.split(':')[1]);
 now+=1000;
 const renewed=issue('fixture').iceServers[1];
 assert.notEqual(server.username,renewed.username);
 assert.equal(server.username.split(':')[1],renewed.username.split(':')[1]);
 assert(!JSON.stringify(a).includes(secret));assert.equal(issue('fixture').expiresAt,4601000);
});
test('ICE reaches only native attempt messages; status is redacted and credentials retire before expiry',()=>{
 let now=1000000;const issue=createIceIssuer({turnUrls:['turn:turn.example'],secret:'fixture-not-production-1234567890',deviceIds:['fixture'],ttlSeconds:600,now:()=>now});
 const rtc=createRtcSessions({enabled:true,now:()=>now,closeMedia(){},iceIssuer:issue});
 const r={id:'fixture',generation:1},s={rtcCapable:true,lease:'lease'};
 const opened=rtc.open(r,s,'principal'),host=rtc.hostPoll(s);
 assert.deepEqual(opened.iceServers,host.iceServers);
 assert.equal(opened.renewAfterMs,480000);
 assert(!JSON.stringify(rtc.summary(s)).includes('credential'));
 rtc.offer(r,s,{rtcID:opened.rtcID,sdp:'v=0'});rtc.answer(r,s,{rtcID:opened.rtcID,sdp:'v=0'});
 for(let i=0;i<54;i++){
  now+=10000;
  for(const role of ['host','device'])rtc.stats(r,s,{rtcID:opened.rtcID,stats:{state:'connected',sampleAgeMs:0,firstFrameRendered:true}},role);
  rtc.cleanup();
 }
 assert.equal(rtc.metrics().activeRtc,0);
 assert.equal(rtc.hostPoll(s).type,'rtc_stop');
 const next=rtc.open(r,s,'principal');assert.notEqual(next.iceServers[0].username,opened.iceServers[0].username);
});

test('external ICE is restricted to operator allowlisted paired IDs',()=>{
 assert.throws(()=>createIceIssuer({stunUrls:['stun:host']}),{message:'invalid_ice_configuration'});
 const issue=createIceIssuer({stunUrls:['stun:host'],deviceIds:['approved']});
 assert.deepEqual(issue('other'),{iceServers:[],expiresAt:null,iceTransportPolicy:'all'});
 assert.equal(issue('approved').iceServers.length,1);
});

test('relay-only diagnostic policy is operator-controlled and requires TURN',()=>{
 assert.throws(()=>createIceIssuer({transportPolicy:'relay'}),{message:'invalid_ice_configuration'});
 assert.throws(()=>createIceIssuer({transportPolicy:'invalid'}),{message:'invalid_ice_configuration'});
 const issue=createIceIssuer({transportPolicy:'relay',turnUrls:['turn:host'],secret:'fixture-only-secret-1234567890123',deviceIds:['pilot']});
 assert.equal(issue('pilot').iceTransportPolicy,'relay');
 assert.equal(issue('other').iceTransportPolicy,'all');
});
