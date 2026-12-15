import { randomUUID } from 'node:crypto';
import { createIceIssuer } from './ice.mjs';
import { admissionVictim } from './principal.mjs';
const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };
const reasons = new Set(['timeout','failed','closed','fallback','reconfigured','revoked','stale','frame_stalled','fair_share']);
const states = new Set(['new','connecting','connected','failed','closed']);
const candidates = new Set(['host','srflx','prflx','relay']);
const counts = new Set(['bytesSent','bytesReceived','framesEncoded','framesDecoded','framesRendered','framesDropped','audioPacketsReceived']);
const durations = new Set(['currentRoundTripTimeMs','jitterMs','sampleAgeMs','negotiationMs']);
export function validateRtcStats(input) {
  if (!input || Array.isArray(input) || typeof input !== 'object' || !states.has(input.state)) fail(400,'invalid_rtc_stats');
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'state') out[key] = value;
    else if (key === 'firstFrameRendered') { if (typeof value !== 'boolean') fail(400,'invalid_rtc_stats'); out[key]=value; }
    else if (key === 'localCandidateType' || key === 'remoteCandidateType') {
      if (value !== null && !candidates.has(value)) fail(400,'invalid_rtc_stats');
      out[key] = value;
    } else if (key === 'candidateProtocol') {
      if (value !== null && value !== 'udp' && value !== 'tcp') fail(400,'invalid_rtc_stats');
      out[key] = value;
    } else if (counts.has(key)) {
      if (value !== null && (!Number.isSafeInteger(value) || value < 0)) fail(400,'invalid_rtc_stats');
      out[key] = value;
    } else if (durations.has(key)) {
      if (value !== null && (!Number.isFinite(value) || value < 0 || value > 60000)) fail(400,'invalid_rtc_stats');
      out[key] = value;
    } else fail(400,'invalid_rtc_stats');
  }
  if (!Number.isFinite(out.sampleAgeMs)) fail(400,'invalid_rtc_stats');
  return out;
}
function sdp(value) {
  if (typeof value !== 'string' || !value.startsWith('v=0') || Buffer.byteLength(value) > 131072 || value.includes('\0')) fail(400,'invalid_rtc_sdp');
  return value;
}
// Transient SDP never enters persisted records, status, errors or logs.
export function createRtcSessions({ enabled = false, now = Date.now, capacity = 64, closeMedia, iceIssuer = createIceIssuer() }) {
  const active = new Set();
  let sequence = 0, preempted = 0;
  function queue(s, item) {
    s.rtcQueue ||= [];
    if (s.rtcQueue.length >= 8) fail(503,'rtc_queue_full');
    s.rtcQueue.push(item);
  }
  function close(s, reason = 'closed', notify = true) {
    const a = s.rtc;
    if (!a) return;
    s.rtc = null;
    active.delete(s);
    s.rtcQueue = (s.rtcQueue || []).filter(x => x.rtcID !== a.id);
    if (notify) queue(s, { type:'rtc_stop', rtcID:a.id, generation:a.generation, reason:reasons.has(reason)?reason:'closed' });
    a.offer = null; a.answer = null;
  }
  function current(r, s, id) {
    const a = s.rtc;
    if (!a || a.id !== id || a.generation !== r.generation || a.lease !== s.lease) fail(409,'stale_rtc_attempt');
    if (now() > a.deadline) { close(s,'timeout'); fail(409,'rtc_attempt_expired'); }
    return a;
  }
  function available(s) { return enabled && s.rtcCapable === true; }
  return {
    available,
    close,
    open(r,s,principal) {
      if (typeof principal !== 'string' || !principal) fail(400,'invalid_client_address');
      if (!available(s)) fail(409,'rtc_unavailable');
      if (s.rtc) fail(409,'rtc_attempt_active');
      if ((s.rtcQueue?.length || 0) >= 7) fail(503,'rtc_queue_full');
      if (active.size >= capacity) {
        const slots=[...active].map(state=>({state,principal:state.rtc.principal,sequence:state.rtc.sequence}));
        const donor=admissionVictim(slots,principal);
        if (!donor) fail(503,'rtc_capacity');
        close(donor.state,'fair_share'); preempted++;
      }
      const ice = iceIssuer(r.id);
      closeMedia(s,'rtc_started');
      const a = { id:randomUUID(), principal, sequence:++sequence, generation:r.generation, lease:s.lease, createdAt:now(), deadline:now()+20000, offer:null, answer:null, host:null, device:null, connected:false, connectedAt:null, iceExpiresAt:ice.expiresAt };
      s.rtc = a; active.add(s);
      queue(s,{type:'rtc_offer',rtcID:a.id,generation:a.generation,timeoutMs:15000,iceServers:ice.iceServers,iceTransportPolicy:ice.iceTransportPolicy,display:s.display||null});
      return {rtcID:a.id,generation:a.generation,timeoutMs:15000,iceServers:ice.iceServers,iceTransportPolicy:ice.iceTransportPolicy,renewAfterMs:ice.expiresAt===null?null:Math.max(0,ice.expiresAt-now()-120000)};
    },
    hostPoll(s) { return (s.rtcQueue || []).shift() || {type:'pending'}; },
    offer(r,s,b) {
      const a=current(r,s,b.rtcID), value=sdp(b.sdp);
      if (a.offer !== null && a.offer !== value) fail(409,'rtc_offer_conflict');
      a.offer=value;
    },
    poll(r,s,b) { const a=current(r,s,b.rtcID); return a.offer ? {type:'offer',rtcID:a.id,sdp:a.offer} : {type:'pending',rtcID:a.id}; },
    answer(r,s,b) {
      const a=current(r,s,b.rtcID), value=sdp(b.sdp);
      if (!a.offer) fail(409,'rtc_offer_pending');
      if (a.answer !== null) { if (a.answer !== value) fail(409,'rtc_answer_conflict'); return; }
      queue(s,{type:'rtc_answer',rtcID:a.id,generation:a.generation,sdp:value});
      a.answer=value;
    },
    stop(r,s,b) { current(r,s,b.rtcID); close(s,b.reason); },
    stats(r,s,b,role) {
      const a=current(r,s,b.rtcID), stats=validateRtcStats(b.stats);
      a[role]={stats,at:now()};
      if (role === 'device' && stats.state === 'connected' && (stats.firstFrameRendered === true || stats.framesRendered > 0) && a.answer) { a.connected=true; a.connectedAt ??= now(); }
      if (a.connected) a.deadline=now()+30000;
      if (stats.state === 'failed' || stats.state === 'closed') close(s,stats.state);
    },
    summary(s) {
      const a=s.rtc; if (!a) return null;
      const observation=v=>v?{...v.stats,sampleAgeMs:Math.min(86400000,(v.stats.sampleAgeMs||0)+Math.max(0,now()-v.at))}:null;
      return {protocol:1,rtcID:a.id,generation:a.generation,state:a.connected?'connected':'connecting',ageMs:Math.max(0,now()-a.createdAt),host:observation(a.host),device:observation(a.device)};
    },
    cleanup() {
      for (const s of active) {
        const a=s.rtc;
        // Rendering can be reported before the host's first five-second heartbeat.
        // Give each missing first observation one bounded grace period, without
        // letting the other peer's continuing reports extend it indefinitely.
        const stale = observation => now() - (observation?.at ?? a.connectedAt) > 30000;
        if ((a.iceExpiresAt !== null && now() >= a.iceExpiresAt - 60000) || now()>a.deadline || (a.connected && (stale(a.host) || stale(a.device)))) close(s,'timeout');
      }
    },
    metrics() { return {activeRtc:active.size,rtcPreempted:preempted}; }
  };
}
