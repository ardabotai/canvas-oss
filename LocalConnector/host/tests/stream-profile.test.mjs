import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {loadCaptureTesting} from './mux-fixture.mjs';

test('local feedback requires sustained measured pressure and slowly recovers within profile',()=>{
 const {tuneProfile,STREAM_PROFILES}=loadCaptureTesting();
 let s={profile:'animation',fps:30,good:0,bad:0,reason:'profile'};
 const pressure={queueDrops:1,pending:0,encodeLatencyMs:1}, healthy={queueDrops:0,pending:0,encodeLatencyMs:2};
 s=tuneProfile(s,pressure);assert.equal(s.fps,30);
 s=tuneProfile(s,pressure);assert.equal(s.fps,15);
 for(let i=0;i<4;i++)s=tuneProfile(s,healthy);assert.equal(s.fps,15);
 s=tuneProfile(s,healthy);assert.equal(s.fps,20);
 for(let i=0;i<100;i++)s=tuneProfile(s,healthy);assert.equal(s.fps,30);
 s={profile:'static',fps:5,good:0,bad:0,reason:'profile'};
 for(let i=0;i<100;i++)s=tuneProfile(s,pressure);assert.equal(s.fps,2);
 for(let i=0;i<100;i++)s=tuneProfile(s,healthy);assert.equal(s.fps,5);
 assert.equal(STREAM_PROFILES.static.bitrate,2_000_000);
});

test('session replacement fences old delivery and stop; dispose cancels readers and closes encoders',async()=>{
 let now=1, stopped=0, cancelled=0;const timers=new Set(), encoders=[];
 const context={TextEncoder,TextDecoder,DataView,Uint8Array,ArrayBuffer,Math,Date,Promise,Map,Object,Number,
  performance:{now:()=>now},btoa:s=>Buffer.from(s,'binary').toString('base64'),
  setInterval:fn=>{timers.add(fn);return fn;},clearInterval:fn=>timers.delete(fn),
  MediaStreamTrackProcessor:class {constructor(){this.readable={getReader:()=>{let finish;return {read:()=>new Promise(r=>finish=r),cancel:()=>{cancelled++;finish?.({done:true});}}}}}},
  VideoEncoder:class {constructor(callback){this.cb=callback;this.state='unconfigured';this.encodeQueueSize=0;encoders.push(this);}configure(c){this.config=c;this.state='configured';}close(){this.state='closed';}},
  AudioEncoder:class {constructor(){this.state='unconfigured';encoders.push(this);}close(){this.state='closed';}},
  deliverChunk:async()=>{},
 };
 context.globalThis=context;
 vm.runInNewContext(readFileSync(new URL('../extension/capture.js',import.meta.url),'utf8'),context);
 const track={stop:()=>stopped++};context.encodeStream({getAudioTracks:()=>[track],getVideoTracks:()=>[track],getTracks:()=>[track,track]});
 assert.equal(context.setStreamProfile('bogus'),false);assert.equal(context.setStreamProfile('static'),true);
 context.startRecording(1);assert.equal(context.captureStats().videoBitrate,2_000_000);
 assert.equal(context.setVideoBitrate(1,50_000_000),true);assert.equal(context.captureStats().videoBitrate,2_000_000);
 context.startRecording(2);context.stopRecording(1);
 encoders[0].cb.error();assert.equal(context.captureError,null,'stale encoder error cannot poison replacement');
 assert.equal(context.captureStats().generation,2);assert.equal(context.setVideoBitrate(1,1_000_000),false);
 assert.equal(context.requestKeyFrame(1),false);assert.equal(timers.size,1);
 assert.equal(context.setStreamProfile('animation'),true);assert.equal(context.captureStats().videoBitrate,10_000_000);
 assert.equal(context.setStreamProfile('static'),true);assert.equal(context.captureStats().videoBitrate,2_000_000);
 context.setVideoBitrate(2,1_000_000);context.setStreamProfile('animation');assert.equal(context.captureStats().videoBitrate,1_000_000,'receiver ceiling survives profile change');
 assert.equal(encoders[0].state,'closed');assert.equal(encoders[1].state,'closed');
 await context.disposeCapture();assert.equal(context.captureStats().active,false);
 assert.equal(context.captureStats().endToEndLatencyMs,null);assert.equal(context.captureStats().receiverRenderedFrames,null);
 assert.equal(timers.size,0);assert.equal(stopped,2);assert.equal(cancelled,2);assert.equal(context.startRecording(3),false);
});
