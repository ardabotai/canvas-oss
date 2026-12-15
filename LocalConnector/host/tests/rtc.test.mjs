import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
function fixture() {
  const timers = new Map();
  let serial = 0,
    stopped = 0;
  const pcs = [];
  const tracks = [
    {
      kind: "audio",
      stop() {
        stopped++;
      },
    },
    {
      kind: "video",
      stop() {
        stopped++;
      },
    },
  ];
  const stream = {
    getTracks: () => tracks,
    getAudioTracks: () => [tracks[0]],
    getVideoTracks: () => [tracks[1]],
  };
  class PC extends EventTarget {
    constructor(config) {
      super();
      this.config = config;
      this.connectionState = "new";
      this.iceGatheringState = "complete";
      this.senders = [];
      pcs.push(this);
    }
    addTransceiver(track, options) {
      const sender = {
        track,
        parameters: { encodings: [{}] },
        getParameters() {
          return this.parameters;
        },
        async setParameters(value) {
          this.parameters = value;
        },
      };
      this.senders.push(sender);
      return {
        sender,
        options,
        setCodecPreferences: (codecs) => assert(codecs.length),
      };
    }
    getSenders() {
      return this.senders;
    }
    async createOffer() {
      return { type: "offer", sdp: "v=0\r\na=candidate:synthetic\r\n" };
    }
    async setLocalDescription(d) {
      this.localDescription = d;
      this.signalingState = "have-local-offer";
      this.iceConnectionState = "new";
    }
    async setRemoteDescription(d) {
      this.remoteDescription = d;
      this.signalingState = "stable";
      this.iceConnectionState = "checking";
    }
    async getStats() {
      return new Map([
        [
          "out",
          {
            type: "outbound-rtp",
            kind: "video",
            bytesSent: 500,
            framesEncoded: 3,
          },
        ],
        ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
        [
          "pair",
          {
            localCandidateId: "local",
            remoteCandidateId: "remote",
            currentRoundTripTime: 0.002,
          },
        ],
        [
          "local",
          {
            candidateType: "host",
            protocol: "udp",
            address: "private-address",
          },
        ],
        ["remote", { candidateType: "host", address: "remote-private" }],
      ]);
    }
    close() {
      this.connectionState = "closed";
    }
  }
  const context = {
    TextEncoder,
    Number,
    Error,
    performance: { now: () => 10 },
    RTCPeerConnection: PC,
    RTCRtpSender: class {
      static getCapabilities(kind) {
        return {
          codecs: [{ mimeType: kind === "video" ? "video/VP8" : "audio/opus" }],
        };
      }
    },
    setTimeout(fn, ms) {
      const id = ++serial;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };
  context.globalThis = context;
  vm.runInNewContext(
    readFileSync(new URL("../extension/rtc.js", import.meta.url), "utf8"),
    context,
  );
  const sender = context.createRtcSender(stream, {
    profile: () => ({ fps: 5, bitrate: 2000000 }),
  });
  return { sender, pcs, timers, tracks, stopped: () => stopped, context };
}
test("sender uses real A/V tracks, bounded profile and no external ICE; status excludes SDP/IPs", async () => {
  const f = fixture();
  assert(f.sender.capable());
  const offer = await f.sender.offer("attempt-1");
  assert(offer.sdp.startsWith("v=0"));
  assert.equal(f.pcs[0].config.iceServers.length, 0);
  assert.deepEqual(
    f.pcs[0].senders.map((s) => s.track),
    f.tracks,
  );
  await f.sender.answer("attempt-1", "v=0\r\nanswer");
  await f.sender.answer("attempt-1", "v=0\r\nanswer");
  const video = f.pcs[0].senders[1];
  assert.equal(video.parameters.encodings[0].maxBitrate, 2000000);
  assert.equal(video.parameters.encodings[0].maxFramerate, 5);
  const observed = await f.sender.stats("attempt-1");
  assert.equal(observed.stats.framesEncoded, 3);
  assert.equal(observed.stats.currentRoundTripTimeMs, 2);
  assert.equal(observed.stats.framesRendered, null);
  assert(!JSON.stringify(observed).includes("private"));
  assert(!JSON.stringify(observed).includes("sdp"));
  assert.equal(f.sender.close("wrong"), false);
  assert(f.sender.active());
  f.sender.close("attempt-1");
  assert.equal(f.timers.size, 0);
  assert.equal(
    f.stopped(),
    0,
    "RTC close must preserve captured tracks for HTTPS fallback",
  );
});
test("local handshake diagnostics distinguish missing answer from ICE checking without exposing SDP", async () => {
  const f = fixture();
  await f.sender.offer("diagnostic");
  const before = await f.sender.stats("diagnostic");
  assert.equal(before.handshake.signalingState, "have-local-offer");
  assert.equal(before.handshake.hasRemoteDescription, false);
  assert.equal(before.handshake.answerApplied, false);
  await f.sender.answer("diagnostic", "v=0\r\na=ice-pwd:private-password\r\na=candidate:private-address");
  const after = await f.sender.stats("diagnostic");
  assert.equal(after.handshake.signalingState, "stable");
  assert.equal(after.handshake.iceConnectionState, "checking");
  assert.equal(after.handshake.hasRemoteDescription, true);
  assert.equal(after.handshake.answerApplied, true);
  assert(!("handshake" in after.stats), "relay telemetry schema is unchanged");
  assert(!JSON.stringify(after).includes("private"));
  f.pcs[0].signalingState = "private-unexpected-state";
  assert.equal((await f.sender.stats("diagnostic")).handshake.signalingState, null);
  f.sender.close("diagnostic");
});
test("stale callbacks and oversized answers cannot poison replacement; close is idempotent", async () => {
  const f = fixture();
  await f.sender.offer("first");
  const old = f.pcs[0];
  await f.sender.offer("second");
  assert.equal(old.connectionState, "closed");
  await assert.rejects(f.sender.answer("first", "v=0"), /rtc_stale_attempt/);
  assert(f.sender.active());
  assert.equal(f.sender.close("first"), false);
  await assert.rejects(
    f.sender.answer("second", "x".repeat(131073)),
    /rtc_invalid_sdp/,
  );
  assert(f.sender.active());
  assert.equal(f.sender.close("second"), true);
  assert.equal(f.sender.close("second"), false);
  assert.equal(f.timers.size, 0);
});
test("negotiation and authenticated keepalive are finite and clear on connected/close", async () => {
  const f = fixture();
  await f.sender.offer("one");
  const deadline = [...f.timers.values()].find((t) => t.ms === 15000);
  deadline.fn();
  assert(!f.sender.active());
  await f.sender.offer("two");
  const pc = f.pcs[1];
  pc.connectionState = "connected";
  pc.onconnectionstatechange();
  assert(![...f.timers.values()].some((t) => t.ms === 15000));
  assert(f.sender.touch("two"));
  const lease = [...f.timers.values()].find((t) => t.ms === 35000);
  lease.fn();
  assert(!f.sender.active());
  assert.equal(f.timers.size, 0);
});
test("a failed old offer never closes a replacement created while its promise resolves", async () => {
  const f = fixture();
  let release;
  const prototype = f.context.RTCPeerConnection.prototype;
  const original = prototype.createOffer;
  prototype.createOffer = function () {
    if (f.pcs.length === 1) return new Promise((r) => (release = r));
    return original.call(this);
  };
  const old = f.sender.offer("old");
  const next = await f.sender.offer("new");
  release({ type: "offer", sdp: "v=0\r\na=candidate:old" });
  await assert.rejects(old, /rtc_stale_attempt/);
  assert.equal(next.rtcID, "new");
  assert(f.sender.active());
  f.sender.close("new");
});

test("late profile rejection never closes a replacement", async () => {
  const f = fixture();
  await f.sender.offer("old");
  let reject;
  f.pcs[0].senders[0].setParameters = () => new Promise((_, r) => (reject = r));
  const pending = f.sender.applyProfile();
  await f.sender.offer("replacement");
  reject(Error("old encoder failed"));
  await assert.rejects(pending, /old encoder failed/);
  assert(f.sender.active());
  assert.equal((await f.sender.stats("replacement")).state, "new");
  f.sender.close("replacement");
});


test("transport diagnostics expose section counts but no SDP credentials or candidate endpoints", async () => {
  const f = fixture(); await f.sender.offer("shape");
  const secret = "private-secret-xyz";
  await f.sender.answer("shape", `v=0\r\na=group:BUNDLE ${secret} other\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:${secret}\r\na=ice-ufrag:${secret}\r\na=ice-pwd:${secret}\r\na=candidate:xyz 1 UDP 123 192.0.2.33 12345 typ host\r\na=end-of-candidates\r\nm=video 0 UDP/TLS/RTP/SAVPF 96\r\na=mid:other\r\n`);
  const h = (await f.sender.stats("shape")).handshake;
  assert.equal(h.remoteDescription.bundleMembers, 2);
  const [audio, video] = h.remoteDescription.sections;
  assert.equal(audio.bundleMaster, true); assert.equal(audio.credentialsPresent, true);
  assert.equal(audio.candidates, 1); assert.equal(audio.udp, 1); assert.equal(audio.endOfCandidates, true);
  assert.equal(video.portZero, true); assert.equal(video.candidates, 0);
  assert(!JSON.stringify(h).includes(secret)); assert(!JSON.stringify(h).includes("192.0.2.33"));
});

test("transport shape distinguishes bundle-only port zero and inherited ICE credentials", async () => {
  const f = fixture(); await f.sender.offer("inherited");
  f.pcs[0].localDescription = {type:"offer", sdp:"v=0\r\na=group:BUNDLE a v\r\na=ice-ufrag:secret\r\na=ice-pwd:secret\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:a\r\nm=video 0 UDP/TLS/RTP/SAVPF 96\r\na=mid:v\r\na=bundle-only\r\n"};
  const sections=(await f.sender.stats("inherited")).handshake.localDescription.sections;
  assert.equal(sections[1].portZero,true); assert.equal(sections[1].bundleOnly,true);
  assert.equal(sections[0].credentialsPresent,true); assert.equal(sections[1].credentialsPresent,true);
});

test('operator ICE is private, copied and validated before transport changes',async()=>{
 const f=fixture();
 const ice=[{urls:['stun:stun.example']},{urls:['turns:turn.example:5349?transport=tcp'],username:'temporary-user',credential:'temporary-password'}];
 await f.sender.offer('ice-1',ice);
 assert.equal(f.pcs[0].config.iceServers[1].credential,'temporary-password');
 ice[1].credential='changed';assert.equal(f.pcs[0].config.iceServers[1].credential,'temporary-password');
 assert(!JSON.stringify(await f.sender.stats('ice-1')).includes('temporary-'));
 for(const input of [[{urls:['https://private']}],[{urls:['turn:host']}],Array(6).fill({urls:['stun:host']}),{}])
  await assert.rejects(f.sender.offer('ice-2',input),/rtc_invalid_ice/);
 assert.equal(f.pcs.length,1);
 f.sender.close('ice-1');assert.equal(f.timers.size,0);
});

test('explicit operator relay policy is forwarded and invalid policy rejected',async()=>{
 const f=fixture(),ice=[{urls:['turn:fixture.invalid'],username:'temporary-user',credential:'temporary-password'}];
 await f.sender.offer('forced',ice,'relay');assert.equal(f.pcs[0].config.iceTransportPolicy,'relay');
 await assert.rejects(f.sender.offer('invalid',ice,'unknown'),/rtc_invalid_ice/);
 assert.equal(f.pcs.length,1);f.sender.close('forced');
});
