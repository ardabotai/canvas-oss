// Full isolated native display_run -> owned tab capture -> real relay -> Chromium decoder.
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import {turnFixture} from "./turn-fixture.mjs";
import { createDisplayRelay } from "../../../DisplayRelay/server.mjs";
const arg = (key, fallback) => {
  const i = process.argv.indexOf(key);
  return i < 0 ? fallback : process.argv[i + 1];
};
const { chromium } = await import(
  pathToFileURL(
    join(
      resolve(arg("--playwright", "Web/node_modules/@playwright/test")),
      "index.mjs",
    ),
  )
);
const secret = () => randomBytes(32).toString("base64url"),
  state = mkdtempSync(join(tmpdir(), "cnr-")),
  sessionID = "native-rtc";
const binary = resolve(
  process.env.CANVAS_TEST_BINARY || "LocalConnector/cli/target/debug/canvas",
);
let turn;
const turnBinary=arg("--turn-server-binary",null);
const relay = createDisplayRelay({
  iceIssuer: () => turn ? turn.issue() : {iceServers:[],expiresAt:null},
  directory: join(state, "relay"),
  webrtcEnabled: true,
  pollMS: 100,
});
const fixture = createServer((req, res) => {
  res.setHeader(
    "content-type",
    req.url.startsWith("/control/") ? "application/json" : "text/html",
  );
  if (req.url.startsWith("/control/"))
    return res.end(
      JSON.stringify({
        ok: true,
        result: req.url.endsWith("claim_canvas")
          ? { controlToken: secret() }
          : { canvasID: "synthetic-canvas", revision: 1 },
      }),
    );
  res.end(`<!doctype html><body style="background:#246;color:white"><h1>Native captured dashboard</h1><video autoplay muted playsinline></video><script>
window.__novaStreaming={pairing:()=>({link:location.origin+'/agent#'+'a'.repeat(40),canvasID:'synthetic-canvas'}),snapshot:()=>({canvasID:'synthetic-canvas',revision:1,private:false})};
const audio=new AudioContext(),tone=audio.createOscillator();tone.connect(audio.destination);tone.start();let n=0;setInterval(()=>document.querySelector('h1').textContent='Native captured dashboard '+n++,100);
</script>`);
});
const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", r));
let supervisor, browser, env, media;
const report = {
  scope:
    "synthetic loopback (optional real coturn) native display_run + real Chrome tabCapture + RTP audio/video decode; not Android/physical/WAN",
  cases: [],
};
async function eventually(fn, ms = 20000) {
  const until = Date.now() + ms;
  let last;
  while (Date.now() < until) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw last || Error("fixture deadline");
}
function ipc(command) {
  return new Promise((done, fail) => {
    const s = connect(join(state, "host", sessionID, "live.sock"));
    let out = "";
    s.setTimeout(8000, () => s.destroy(Error("IPC deadline")));
    s.on("connect", () => s.write(JSON.stringify(command) + "\n"));
    s.on("data", (b) => (out += b));
    s.on("error", fail);
    s.on("end", () => {
      try {
        done(JSON.parse(out));
      } catch (e) {
        fail(e);
      }
    });
  });
}
try {
  if(turnBinary) turn=await turnFixture(turnBinary,state);
  await listen(relay.server);
  await listen(fixture);
  const base = "http://127.0.0.1:" + relay.server.address().port,
    origin = "http://127.0.0.1:" + fixture.address().port;
  const call = async (path, body = {}, token) => {
    const res = await fetch(base + "/display" + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: "Bearer " + token } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const v = await res.json();
    assert.equal(v.ok, true, path + ": " + JSON.stringify(v));
    return v;
  };
  const device = (await call("/register", { installationKey: secret() }))
    .result;
  const peer = (path, body = {}) => call(path, path === "/rtc/open" ? {generation: 1, ...body} : body, device.deviceToken);
  const display = {
    container: { width: 640, height: 360 },
    viewport: { width: 640, height: 360 },
    screen: { width: 640, height: 360 },
    devicePixelRatio: 1,
    suggestedBackingStore: { width: 640, height: 360 },
    physicalDpi: null,
  };
  const pairing = await peer("/session", { display });
  const claim = (
    await call("/claim", {
      code: pairing.pairing.code,
      claimKey: secret(),
      computer: "isolated native fixture",
    })
  ).result;
  mkdirSync(join(state, "display"), { mode: 0o700 });
  writeFileSync(
    join(state, "display", "current.json"),
    JSON.stringify({
      ...claim,
      sessionID,
      origin: base,
      instance: secret(),
      chrome: process.env.NOVA_HOST_CHROME,
      computer: "isolated native fixture",
    }),
    { mode: 0o600 },
  );
  env = {
    ...process.env,
    NOVA_LOCAL_STATE_DIR: state,
    NOVA_ORIGIN: origin,
    NOVA_DISPLAY_PRESENTATION_ORIGIN: origin,
    NOVA_DISPLAY_WEBRTC: "1",
  };
  supervisor = spawn(binary, ["display_run"], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  supervisor.stderr.resume();
  await eventually(async () => {
    const s = await peer("/session", { display });
    return s.rtcAvailable;
  }, 60000);
  browser = await chromium.launch({
    executablePath: process.env.NOVA_HOST_CHROME,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  const receiver = await browser.newPage();
  await receiver.goto(origin);
  async function direct(label) {
    const before = relay.metrics().bytesForwarded,
      began = Date.now();
    const opened=(await peer("/rtc/open")).result, id=opened.rtcID;
    const incoming = await eventually(async () => {
      const p = (await peer("/rtc/poll", { rtcID: id })).result;
      return p.type === "offer" ? p : null;
    });
    const answer = await receiver.evaluate(async ({sdp,iceServers,forceTurn}) => {
      globalThis.frames = 0;
      globalThis.firstFrameAt = null;
      globalThis.pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: forceTurn ? "relay" : "all" });
      const stream = new MediaStream(),
        video = document.querySelector("video");
      video.srcObject = stream;
      const frame = () => {
        frames++;
        firstFrameAt ??= Date.now();
        globalThis.frameCallback = video.requestVideoFrameCallback(frame);
      };
      globalThis.frameCallback = video.requestVideoFrameCallback(frame);
      globalThis.rxAudio = new AudioContext();
      globalThis.analyser = rxAudio.createAnalyser();
      analyser.fftSize = 512;
      const silent = rxAudio.createGain();
      silent.gain.value = 0;
      analyser.connect(silent);
      silent.connect(rxAudio.destination);
      pc.ontrack = (e) => {
        stream.addTrack(e.track);
        if (e.track.kind === "audio")
          rxAudio
            .createMediaStreamSource(new MediaStream([e.track]))
            .connect(analyser);
      };
      await pc.setRemoteDescription({ type: "offer", sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await new Promise((resolve) => {
        if (pc.iceGatheringState === "complete") return resolve();
        const timer = setTimeout(done, 3000);
        function done() {
          clearTimeout(timer);
          pc.removeEventListener("icegatheringstatechange", changed);
          resolve();
        }
        function changed() {
          if (pc.iceGatheringState === "complete") done();
        }
        pc.addEventListener("icegatheringstatechange", changed);
      });
      return pc.localDescription.sdp;
    }, {sdp:incoming.sdp,iceServers:opened.iceServers,forceTurn:!!turn});

    await peer("/rtc/answer", { rtcID: id, sdp: answer });
    await receiver.waitForFunction(
      () => frames > 5 && pc.connectionState === "connected",
      null,
      { timeout: 15000 },
    );
    await new Promise((r) => setTimeout(r, 1000));
    const received = await receiver.evaluate(async () => {
      const stats = await pc.getStats();
      let video, audio, pair;
      stats.forEach((r) => {
        if (r.type === "inbound-rtp") {
          if (r.kind === "video") video = r;
          if (r.kind === "audio") audio = r;
        }
        if (r.type === "transport" && r.selectedCandidatePairId)
          pair = stats.get(r.selectedCandidatePairId);
      });
      const samples = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(samples);
      let energy = 0;
      for (const v of samples) energy += v * v;
      return {
        renderCallbacks: frames,
        firstFrameAt,
        framesDecoded: video?.framesDecoded ?? null,
        bytesReceived:
          (video?.bytesReceived || 0) + (audio?.bytesReceived || 0),
        audioPackets: audio?.packetsReceived ?? 0,
        audioPcmRms: Math.sqrt(energy / samples.length),
        localCandidateType: pair
          ? stats.get(pair.localCandidateId)?.candidateType
          : null,
        remoteCandidateType: pair
          ? stats.get(pair.remoteCandidateId)?.candidateType
          : null,
      };
    });

    if(turn) {assert.equal(received.localCandidateType,"relay");assert.equal(received.remoteCandidateType,"relay");}
    assert(received.framesDecoded > 5);
    assert(received.audioPackets > 0);
    assert(received.audioPcmRms > 0.001);
    assert.equal(relay.metrics().bytesForwarded, before);
    const sender = await ipc({ command: "rtc", action: "stats", rtcID: id });
    assert(sender.ok);
    if(turn) assert(sender.handshake.localDescription.sections.some(s => s.relay > 0));
    assert(sender.stats.bytesSent > 0);
    assert.equal(sender.handshake.signalingState, "stable");
    assert.equal(sender.handshake.hasRemoteDescription, true);
    assert.equal(sender.handshake.answerApplied, true);
    assert(sender.handshake.remoteDescription.sections.some(s => s.bundleMaster && s.candidates > 0));
    assert(["connected", "completed"].includes(sender.handshake.iceConnectionState));
    report.cases.push({
      label,
      elapsedMs: Date.now() - began,
      sender: sender.stats,
      receiver: received,
      relayMediaBytes: 0,
    });
    await peer("/rtc/close", { rtcID: id, reason: "closed" });
    await eventually(
      async () =>
        !(await ipc({ command: "rtc", action: "stats", rtcID: id })).stats,
    );
    await receiver.evaluate(async () => {
      document.querySelector("video").cancelVideoFrameCallback(frameCallback);
      pc.close();
      await rxAudio.close();
      document.querySelector("video").srcObject = null;
    });
  }
  await direct("native-first-connection");
  const timeoutBegan = Date.now();
  const failed = (await peer("/rtc/open")).result.rtcID;
  await eventually(async () => {
    const p = (await peer("/rtc/poll", { rtcID: failed })).result;
    return p.type === "offer";
  });
  // No answer: real sender negotiation deadline must close the attempt.
  await eventually(
    async () =>
      !(await ipc({ command: "rtc", action: "stats", rtcID: failed })).stats,
    19000,
  );
  const negotiationTimeoutMs = Date.now() - timeoutBegan;
  assert(negotiationTimeoutMs >= 14000 && negotiationTimeoutMs < 21000);
  await peer("/rtc/close", { rtcID: failed, reason: "timeout" });
  const chunks = [];
  media = request(
    base + "/display/media",
    { headers: { authorization: "Bearer " + device.deviceToken } },
    (res) => {
      assert.equal(res.statusCode, 200);
      res.on("data", (b) => chunks.push(b));
    },
  );
  media.on("error", () => {});
  media.end();
  await eventually(
    () => chunks.reduce((n, b) => n + b.length, 0) > 10000,
    15000,
  );
  await new Promise((r) => setTimeout(r, 1200));
  media.destroy();
  media = null;
  const bytes = Buffer.concat(chunks);
  const decoded = await receiver.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)),
      v = document.querySelector("video");
    v.src = URL.createObjectURL(new Blob([bytes], { type: "video/webm" }));
    await v.play();
    await new Promise((resolve, reject) => {
      const t = setTimeout(
        () => reject(Error("fallback decode deadline")),
        5000,
      );
      v.requestVideoFrameCallback(() => {
        clearTimeout(t);
        resolve();
      });
    });
    const result = { width: v.videoWidth, height: v.videoHeight };
    v.pause();
    URL.revokeObjectURL(v.src);
    v.removeAttribute("src");
    v.load();
    return result;
  }, bytes.toString("base64"));
  assert.equal(decoded.width, 640);
  assert.equal(decoded.height, 360);
  report.cases.push({
    label: "unanswered-timeout-native-HTTPS-fallback",
    negotiationTimeoutMs,
    bytes: bytes.length,
    decoded,
  });
  await new Promise((r) => setTimeout(r, 1000));
  await direct("native-reconnect");
  const out = arg("--out", null);
  if (out) writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
} finally {
  await turn?.close();
  media?.destroy();
  await browser?.close();
  if (supervisor) {
    writeFileSync(join(state, "display", "stop"), "");
    if (supervisor.exitCode === null && supervisor.signalCode === null) {
      try {
        await eventually(
          () => supervisor.exitCode !== null || supervisor.signalCode !== null,
          6000,
        );
      } catch {
        supervisor.kill("SIGTERM");
        try {
          await eventually(
            () =>
              supervisor.exitCode !== null || supervisor.signalCode !== null,
            3000,
          );
        } catch {
          supervisor.kill("SIGKILL");
          await new Promise((r) => supervisor.once("exit", r));
        }
      }
    }
  }
  if (env) {
    await new Promise((resolve) => {
      const p = spawn(binary, ["host_stop"], {
        env,
        stdio: ["pipe", "ignore", "ignore"],
      });
      p.stdin.end(JSON.stringify({ sessionID }));
      p.on("exit", resolve);
      p.on("error", resolve);
    });
  }
  await relay.close();
  await new Promise((r) => fixture.close(r));
  rmSync(state, { recursive: true, force: true });
}
