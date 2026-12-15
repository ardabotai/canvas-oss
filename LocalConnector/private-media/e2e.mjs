import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { MediaSession, PrivateVault } from "./session.mjs";
import { FixtureOwnerAuth } from "./owner-auth.mjs";
import { serveSession } from "./server.mjs";
const { chromium } = await import(
  pathToFileURL(resolve("Web/node_modules/@playwright/test/index.mjs"))
);
const state = await mkdtemp(join(tmpdir(), "canvas-private-media-"));
const secret = "SYNTHETIC-PRIVATE-" + randomBytes(12).toString("hex");
const cap = () => randomBytes(32).toString("base64url");
const executablePath = process.env.NOVA_HOST_CHROME || "/usr/bin/chromium";
let fixture,
  browser,
  app,
  second,
  secondApp,
  loginCount = 0,
  slowStarted = false;
const report = {
  scope:
    "Isolated Chromium tabCapture RTP VP8/Opus to software receiver; emulated mobile takeover. No real provider/account, physical phone, DRM, LAN/WAN or production qualification.",
  checks: [],
};
const check = (x) => {
  report.checks.push(x);
  console.log(x);
};
async function deadline(operation, ms, label) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(label)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
// A suspended browser AudioContext may never resolve resume(). The outer
// deadline must still fail even when the entire browser evaluation is stuck.
await assert.rejects(
  deadline(() => new Promise(() => {}), 20, "synthetic-resume-timeout"),
  /synthetic-resume-timeout/,
);
async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  let error;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      error = e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw error || Error("deadline");
}
try {
  execFileSync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=960x540:rate=15",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    "8",
    "-c:v",
    "libvpx",
    "-b:v",
    "700k",
    "-c:a",
    "libopus",
    "-y",
    join(state, "clip.webm"),
  ]);
  const clip = await readFile(join(state, "clip.webm"));
  fixture = createServer(async (req, res) => {
    if (req.url === "/clip.webm") {
      res.setHeader("content-type", "video/webm");
      res.setHeader("accept-ranges", "bytes");
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
      if (range) {
        const start = Number(range[1]),
          end = range[2]
            ? Math.min(Number(range[2]), clip.length - 1)
            : clip.length - 1;
        res.writeHead(206, {
          "content-range": `bytes ${start}-${end}/${clip.length}`,
          "content-length": end - start + 1,
        });
        return res.end(clip.subarray(start, end + 1));
      }
      res.setHeader("content-length", clip.length);
      return res.end(clip);
    }
    if (req.url === "/captions.vtt") {
      res.setHeader("content-type", "text/vtt");
      return res.end("WEBVTT\n\n00:00.000 --> 00:08.000\nSynthetic captions\n");
    }
    if (req.url === "/slow") {
      slowStarted = true;
      await new Promise((r) => setTimeout(r, 600));
    }
    if (req.url === "/empty")
      return res.end("<!doctype html><p>No supported media here</p>");
    if (req.url === "/login" && req.method === "POST") {
      let body = "";
      for await (const c of req) body += c;
      const args = new URLSearchParams(body);
      if (args.get("password") === secret) loginCount++;
      if (args.get("password") !== secret) {
        res.statusCode = 403;
        return res.end("Test login rejected");
      }
      res.writeHead(302, {
        "set-cookie": "fixture=" + secret + "; HttpOnly; SameSite=Strict",
        location: "/player",
      });
      return res.end();
    }
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "/login" });
      return res.end();
    }
    if (req.url === "/login") {
      res.setHeader("content-type", "text/html");
      return res.end(
        '<style>body{margin:0;background:#ff00ff}input,button{display:block;width:400px;height:55px;font-size:24px}form{padding:20px}</style><form method="post" action="/login"><input name="username" autocomplete="username" placeholder="User"><input name="password" type="password" autocomplete="current-password" placeholder="Password"><button>Sign in</button><a href="/player">Return to playback</a></form>',
      );
    }
    if (
      req.url === "/player" &&
      !req.headers.cookie?.includes("fixture=" + secret)
    ) {
      res.writeHead(302, { location: "/login" });
      return res.end();
    }
    res.setHeader("content-type", "text/html");
    res.end(
      `<!doctype html><title>${secret}</title><style>body{margin:0;background:black}video{width:960px;height:540px}</style><video loop playsinline src="/clip.webm" crossorigin="anonymous"><track kind="captions" src="/captions.vtt" srclang="en"></video>${req.url === "/iframe" ? '<iframe src="/login"></iframe>' : ""}<span hidden>${secret}</span><script>${req.url === "/hang" ? 'document.querySelector("video").play=()=>new Promise(()=>{});' : ""}localStorage.setItem('private','${secret}');console.log('${secret}');</script>`,
    );
  });
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  const origin = "http://127.0.0.1:" + fixture.address().port;
  const adapter = {
    controlledFixture: true,
    presentation: "trusted-fixture-whole-tab-v1",
    origin,
    startPath: "/login",
    playbackPaths: [
      "/player",
      "/redirect",
      "/iframe",
      "/hang",
      "/slow",
      "/empty",
    ],
    media: [
      { id: "test", title: "Synthetic video", path: "/player" },
      {
        id: "auth",
        title: "Authentication redirect fixture",
        path: "/redirect",
      },
      { id: "iframe", title: "Subframe fixture", path: "/iframe" },
      { id: "hang", title: "Hung control fixture", path: "/hang" },
      { id: "slow", title: "Slow navigation", path: "/slow" },
      { id: "empty", title: "No media", path: "/empty" },
    ],
  };
  const vault = new PrivateVault(join(state, "vault"), randomBytes(32));
  let now = Date.now();
  const session = new MediaSession({
    scope: ["fixture-user", "fixture-provider", "fixture-host"],
    adapter,
    vault,
    now: () => now,
  });
  await session.launch(chromium, executablePath);
  const credentials = {
    ownerCapability: cap(),
    agentCapability: cap(),
    receiverCapability: cap(),
  };
  const ownerPassword = "synthetic-owner-" + cap();
  const ownerAuth = new FixtureOwnerAuth({
    user: session.scope[0],
    password: ownerPassword,
  });
  app = await serveSession(session, { ...credentials, ownerAuth });
  let ownerRequest;
  async function api(
    path,
    body = {},
    credential = credentials.agentCapability,
    headers = {},
  ) {
    if (credential === credentials.ownerCapability && ownerRequest) {
      const response = await ownerRequest.post(app.origin + path, {
        data: body,
        headers,
      });
      const value = await response.json();
      assert.ok(!JSON.stringify(value).includes(secret));
      return { status: response.status(), ...value };
    }
    const r = await fetch(app.origin + path, {
      method: "POST",
      headers: {
        authorization: "Bearer " + credential,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    });
    const v = await r.json();
    assert.ok(!JSON.stringify(v).includes(secret));
    return { status: r.status, ...v };
  }
  browser = await chromium.launch({
    executablePath,
    chromiumSandbox: true,
    args: ["--autoplay-policy=no-user-gesture-required"],
    ignoreDefaultArgs: ["--mute-audio"],
  });
  const rc = await browser.newContext({
      extraHTTPHeaders: {
        authorization: "Bearer " + credentials.receiverCapability,
      },
    }),
    receiver = await rc.newPage();
  await receiver.goto(app.origin + "/receiver");
  await until(() => session.ready);
  assert.equal((await api("/agent", { action: "status" })).error, "needs_user");
  const pc = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    }),
    phone = await pc.newPage();
  ownerRequest = phone.request;
  phone.on("response", async (r) => {
    if (r.url().endsWith("/private/done") && r.status() !== 200)
      console.log("resume-stage", await r.json());
  });
  async function handoff() {
    const h = await api("/owner/handoff", {}, credentials.ownerCapability);
    assert.equal(h.status, 200);
    await phone.goto(h.url);
    await phone
      .locator("#message")
      .filter({ hasText: "Private control:" })
      .waitFor();
    return h.url;
  }
  const safeLink = await api("/agent", { action: "request_control" });
  assert.equal(new URL(safeLink.url).hash, "");
  assert.equal(safeLink.requiresOwnerAuthentication, true);
  const stranger = await browser.newPage();
  await stranger.goto(safeLink.url);
  await stranger.locator("#message").filter({ hasText: "invalid" }).waitFor();
  await stranger.close();
  await phone.goto(app.origin + "/owner/login");
  await phone.locator("#user").fill(session.scope[0]);
  await phone.locator("#password").fill(ownerPassword);
  await phone.locator("#login").click();
  await phone.waitForURL(app.origin + "/takeover");
  await phone.goto(safeLink.url);
  await phone
    .locator("#message")
    .filter({ hasText: "Private control:" })
    .waitFor();
  check(
    "agent-visible link grants no takeover access; separately authenticated owner can admit same-session control",
  );
  const url = await handoff();
  assert.equal(
    (
      await (
        await phone.request.post(app.origin + "/private/claim", {
          data: { token: new URL(url).hash.slice(1) },
        })
      ).json()
    ).error,
    "handoff_invalid",
  );
  await until(() =>
    phone.locator("#screen").evaluate((e) => e.naturalWidth > 0),
  );
  let replacementInputs = 0;
  const countInput = (request) => {
    if (request.url().endsWith("/private/input")) replacementInputs++;
  };
  phone.on("request", countInput);
  await phone.evaluate(async () => {
    const target = document.querySelector("#view");
    const touch = new Touch({
      identifier: 77,
      target,
      clientX: 80,
      clientY: 120,
    });
    target.dispatchEvent(
      new TouchEvent("touchstart", {
        touches: [touch],
        changedTouches: [touch],
        cancelable: true,
      }),
    );
    if (!view.busy()) throw Error("touch gesture not started");
    clearPrivate();
    if (view.busy()) throw Error("touch gesture not cleared");
    await connect();
    target.dispatchEvent(
      new TouchEvent("touchend", {
        touches: [],
        changedTouches: [touch],
        cancelable: true,
      }),
    );
  });
  await until(() =>
    phone.locator("#screen").evaluate((e) => e.naturalWidth > 0),
  );
  assert.equal(replacementInputs, 0);
  phone.off("request", countInput);
  check(
    "interrupted touch cannot send into replacement connection or stall private screenshots",
  );
  // Actual responsive image-coordinate mapping -> host focus -> mobile text/paste buffer -> host keyboard.
  const bounds = await phone.locator("#screen").boundingBox();
  await phone.touchscreen.tap(
    bounds.x + (80 / 960) * bounds.width,
    bounds.y + (45 / 540) * bounds.height,
  );
  await phone.locator("#typing").fill("fixture-user");
  await phone.locator("#send").click();
  await phone.touchscreen.tap(
    bounds.x + (80 / 960) * bounds.width,
    bounds.y + (100 / 540) * bounds.height,
  );
  await phone.setViewportSize({ width: 390, height: 480 });
  await pc.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: app.origin,
  });
  await phone.evaluate((value) => navigator.clipboard.writeText(value), secret);
  await phone.locator("#typing").focus();
  await phone.locator("#typing").press("Control+V");
  assert.equal(await phone.locator("#typing").inputValue(), secret);
  await phone.locator("#send").click();
  assert.equal(await phone.locator("#typing").inputValue(), "");
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.locator("#enter").click();
  await until(() => loginCount === 1);
  await phone.route("**/private/done", async (route) => {
    const response = await route.fetch();
    await new Promise((resolve) => setTimeout(resolve, 700));
    await route.fulfill({ response });
  });
  await phone.locator("#done").click();
  await phone
    .locator("#message")
    .filter({ hasText: "Display resumed" })
    .waitFor();
  await phone.unroute("**/private/done");
  check(
    "delayed Done acknowledgment cannot race screenshot polling into a false interruption",
  );
  check(
    "same-session private mobile input, login, one-use claim and explicit resume",
  );
  const playing = await api("/agent", { action: "play" });
  assert.equal(playing.playing, true);
  try {
    await until(
      () =>
        receiver
          .locator("video")
          .evaluate((v) => v.readyState >= 2 && v.currentTime > 0.4),
      20000,
    );
  } catch (e) {
    console.log("capture-health", await session.captureHealth());
    console.log(
      "receiver-state",
      await receiver.locator("video").evaluate((v) => ({
        ready: v.readyState,
        time: v.currentTime,
        error: v.error?.code,
        hasSrc: !!v.getAttribute("src"),
        failure: window.receiverFailure,
      })),
    );
    throw e;
  }
  const pixels = await receiver.locator("video").evaluate((v) => {
    const c = document.createElement("canvas");
    c.width = 32;
    c.height = 18;
    const g = c.getContext("2d");
    g.drawImage(v, 0, 0, 32, 18);
    return [...g.getImageData(0, 0, 32, 18).data].some(
      (x, i) => i % 4 !== 3 && x > 40,
    );
  });
  assert.equal(pixels, true);
  const sampleAudio = () =>
    receiver.locator("video").evaluate(async (v) => {
      if (!globalThis.testAudio || testAudio.stream !== v.srcObject) {
        await globalThis.testAudio?.ctx.close();
        const ctx = new AudioContext(),
          src = ctx.createMediaStreamSource(v.srcObject),
          an = ctx.createAnalyser(),
          silent = ctx.createGain();
        silent.gain.value = 0;
        src.connect(an);
        an.connect(silent);
        silent.connect(ctx.destination);
        globalThis.testAudio = { ctx, an, stream: v.srcObject };
      }
      await testAudio.ctx.resume();
      const a = new Float32Array(testAudio.an.fftSize);
      testAudio.an.getFloatTimeDomainData(a);
      return Math.sqrt(a.reduce((n, x) => n + x * x, 0) / a.length);
    });
  async function waitForAudible() {
    try {
      return await deadline(() => until(async () => {
        const value = await sampleAudio();
        return value > 0.001 ? value : false;
      }, 10000), 10000, "decoded-audio-readiness-timeout");
    } catch (error) {
      console.log(
        "audio-startup-diagnostics",
        await deadline(() => receiver.locator("video").evaluate((v) => ({
          contextState: globalThis.testAudio?.ctx.state,
          readyState: v.readyState,
          tracks: v.srcObject
            ?.getAudioTracks()
            .map((t) => ({
              enabled: t.enabled,
              muted: t.muted,
              state: t.readyState,
            })),
        })), 2000, "audio-diagnostics-timeout").catch(() => ({ unavailable: true })),
        await deadline(() => session.captureHealth(), 2000, "capture-diagnostics-timeout").catch(() => ({ unavailable: true })),
      );
      throw error;
    }
  }
  const rms = await waitForAudible();
  assert.ok(rms > 0.001);
  assert.equal(
    (await api("/agent", { action: "fullscreen", enabled: true }))
      .hostFullscreen,
    true,
  );
  await receiver.evaluate(() => window.receiverFullscreen());
  assert.equal(
    await receiver
      .locator("video")
      .evaluate((v) => document.fullscreenElement === v),
    true,
  );
  assert.equal((await api("/agent", { action: "pause" })).playing, false);
  assert.equal(
    (await api("/agent", { action: "volume", value: 0.3 })).volume,
    0.3,
  );
  assert.ok(
    (await api("/agent", { action: "seek", seconds: 2 })).currentTime >= 1.9,
  );
  assert.equal(
    (await api("/agent", { action: "captions", enabled: true })).captions,
    true,
  );
  await api("/agent", { action: "play" });
  await receiver.reload();
  await until(() =>
    receiver
      .locator("video")
      .evaluate((v) => v.readyState >= 2 && v.currentTime > 0.3),
  );
  assert.ok((await waitForAudible()) > 0.001);
  check("receiver reload reconnects through its scoped lease");
  check(
    "actual tabCapture -> RTP -> decoded pixels/audio RMS; play/pause/seek/volume/captions and separate host/receiver fullscreen",
  );
  for (const action of [
    "eval",
    "cookies",
    "screenshot",
    "network",
    "cdp",
    "rawargv",
    "execute_script",
    "display-browser-access",
  ])
    assert.equal((await api("/agent", { action })).status, 400);
  assert.equal(
    (await api("/agent", { action: "status", script: "document.cookie" }))
      .status,
    400,
  );
  assert.equal((await api("/owner/handoff")).status, 400);
  assert.equal(
    (
      await api("/agent", { action: "status" }, credentials.agentCapability, {
        origin: "https://hostile.example",
      })
    ).status,
    400,
  );
  check(
    "closed agent allowlist, owner capability separation, unknown fields and cross-origin denial",
  );
  await handoff();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal((await session.captureHealth()).rtc.state, "closed");
  assert.equal(
    await receiver
      .locator("video")
      .evaluate((v) => v.paused && !v.srcObject && !v.getAttribute("src")),
    true,
  );
  const quiet = await receiver.evaluate(() => {
    const a = new Float32Array(testAudio.an.fftSize);
    testAudio.an.getFloatTimeDomainData(a);
    return Math.sqrt(a.reduce((n, x) => n + x * x, 0) / a.length);
  });
  assert.ok(quiet < 0.001);
  assert.equal((await api("/agent", { action: "status" })).error, "needs_user");
  await phone.reload();
  await phone
    .locator("#message")
    .filter({ hasText: "Private control:" })
    .waitFor();
  second = new MediaSession({
    scope: ["other-user", "fixture-provider", "fixture-host"],
    adapter: { ...adapter, startPath: "/player" },
    vault,
  });
  await second.launch(chromium, executablePath);
  const secondCredentials = {
    ownerCapability: cap(),
    agentCapability: cap(),
    receiverCapability: cap(),
  };
  secondApp = await serveSession(second, secondCredentials);
  const other = await pc.newPage();
  await other.request.post(secondApp.origin + "/owner/session", {
    headers: { authorization: "Bearer " + secondCredentials.ownerCapability },
    data: {},
  });
  await other.goto(secondApp.origin + "/takeover");
  await other
    .locator("#message")
    .filter({ hasText: "Private control:" })
    .waitFor();
  assert.equal(
    (
      await phone.request.post(app.origin + "/private/check", { data: {} })
    ).status(),
    200,
  );
  assert.equal(
    (
      await other.request.post(secondApp.origin + "/private/check", {
        data: {},
      })
    ).status(),
    200,
  );
  assert.equal(
    (
      await other.request.post(secondApp.origin + "/agent", {
        headers: { authorization: "Bearer " + credentials.agentCapability },
        data: { action: "status" },
      })
    ).status(),
    400,
  );
  await other.locator("#done").click();
  await other
    .locator("#message")
    .filter({ hasText: "Cannot resume" })
    .waitFor();
  assert.equal(second.mode, "private");
  await other.close();
  await secondApp.close();
  secondApp = undefined;
  second = undefined;
  check(
    "two sessions in one mobile browser retain distinct cookies/capabilities; other user cannot reuse provider login",
  );
  await phone.setViewportSize({ width: 844, height: 390 });
  await until(() =>
    phone.locator("#screen").evaluate((e) => e.naturalWidth > 0),
  );
  await phone.locator("#cancel").click();
  assert.equal(session.mode, "private");
  assert.equal((await api("/agent", { action: "play" })).error, "needs_user");
  check(
    "public video cleared/audio silent before private input, sender peer closed, private reconnect/rotation/cancel fail closed",
  );
  const stale = await api("/owner/handoff", {}, credentials.ownerCapability);
  now += 61000;
  assert.equal(
    (
      await (
        await phone.request.post(app.origin + "/private/claim", {
          data: { token: new URL(stale.url).hash.slice(1) },
        })
      ).json()
    ).error,
    "handoff_invalid",
  );
  assert.equal(session.mode, "private");
  const fresh = await handoff();
  now += 300001;
  assert.equal(
    (
      await phone.request.post(app.origin + "/private/check", { data: {} })
    ).status(),
    400,
  );
  assert.equal(session.mode, "private");
  check("handoff expiry and owner-session expiry remain private");
  await handoff();
  await phone.locator("#remember").check();
  await phone.locator("#done").click();
  await until(() => session.mode === "public");
  const restored = await vault.load(session.scope);
  assert.ok(restored.cookies.length);
  const encrypted = await readFile(vault.path(session.scope));
  assert.ok(!encrypted.includes(Buffer.from(secret)));
  second = new MediaSession({
    scope: ["other-user", "fixture-provider", "fixture-host"],
    adapter,
    vault,
  });
  await second.launch(chromium, executablePath);
  assert.equal(await vault.load(second.scope), undefined);
  assert.equal(second.mode, "private");
  await second.close();
  second = undefined;

  assert.equal(
    (await api("/agent", { action: "select", id: "empty" })).supported,
    false,
  );
  const navigation = api("/agent", { action: "select", id: "slow" });
  await until(() => slowStarted);
  let ticketGranted = false;
  const pendingHandoff = api(
    "/owner/handoff",
    {},
    credentials.ownerCapability,
  ).then((x) => {
    ticketGranted = true;
    return x;
  });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(ticketGranted, false);
  assert.equal((await navigation).error, "needs_user");
  const drainedTicket = await pendingHandoff;
  await phone.goto(drainedTicket.url);
  await phone
    .locator("#message")
    .filter({ hasText: "Private control:" })
    .waitFor();
  await phone.locator("#remember").check();
  await phone.locator("#done").click();
  await until(() => session.mode === "public");
  check(
    "actual delayed navigation drains before private ticket; unsupported media reported explicitly",
  );
  // Auth navigation is aborted before paint. Only the owner handoff later loads it privately.
  await receiver.evaluate(() => {
    globalThis.privateMarkerFrames = 0;
    globalThis.markerSamples = 0;
    const v = document.querySelector("video"),
      c = document.createElement("canvas");
    c.width = 8;
    c.height = 8;
    const g = c.getContext("2d");
    function sample() {
      if (v.readyState >= 2) {
        g.drawImage(
          v,
          v.videoWidth * 0.9,
          v.videoHeight * 0.9,
          8,
          8,
          0,
          0,
          8,
          8,
        );
        const a = g.getImageData(0, 0, 8, 8).data;
        let matches = 0;
        for (let i = 0; i < a.length; i += 4)
          if (a[i] > 200 && a[i + 1] < 50 && a[i + 2] > 200) matches++;
        markerSamples++;
        if (matches > 55) privateMarkerFrames++;
      }
      v.requestVideoFrameCallback(sample);
    }
    v.requestVideoFrameCallback(sample);
  });
  await until(() => receiver.evaluate(() => markerSamples >= 3));
  assert.equal(await receiver.evaluate(() => privateMarkerFrames), 0);
  assert.equal(
    (await api("/agent", { action: "select", id: "auth" })).error,
    "needs_user",
  );
  await until(() => session.mode === "private");
  await handoff();
  await until(() =>
    phone.locator("#screen").evaluate((img) => {
      if (!img.naturalWidth) return false;
      const c = document.createElement("canvas");
      c.width = 8;
      c.height = 8;
      const g = c.getContext("2d");
      g.drawImage(
        img,
        img.naturalWidth * 0.9,
        img.naturalHeight * 0.9,
        8,
        8,
        0,
        0,
        8,
        8,
      );
      const a = g.getImageData(0, 0, 8, 8).data;
      let matches = 0;
      for (let i = 0; i < a.length; i += 4)
        if (a[i] > 200 && a[i + 1] < 50 && a[i + 2] > 200) matches++;
      return matches > 55;
    }),
  );
  assert.equal(await receiver.evaluate(() => privateMarkerFrames), 0);
  for (let i = 0; i < 4; i++) await phone.locator("#tab").click();
  await phone.locator("#enter").click();
  await new Promise((r) => setTimeout(r, 250));
  await phone.locator("#remember").check();
  await phone.locator("#done").click();
  await until(() => session.mode === "public");
  assert.equal(
    (await api("/agent", { action: "select", id: "iframe" })).error,
    "needs_user",
  );
  await until(() => session.mode === "private");
  await handoff();
  await phone.locator("#done").click();
  await phone
    .locator("#message")
    .filter({ hasText: "Cannot resume" })
    .waitFor();
  assert.equal(session.mode, "private");
  assert.equal(await receiver.evaluate(() => privateMarkerFrames), 0);
  check(
    "auth redirects/subframes blocked before public paint; private marker absent from decoded receiver frames",
  );
  // The saved prior playback login can be reloaded in a fresh owned browser; no account reauthentication.
  second = new MediaSession({
    scope: session.scope,
    adapter: { ...adapter, startPath: "/player" },
    vault,
  });
  await second.launch(chromium, executablePath);
  const restoreTicket = await second.beginHandoff(),
    restoreOwner = second.claim(restoreTicket.token);
  await second.resume(restoreOwner, { remember: true });
  assert.equal(second.mode, "public");
  await second.agent({ action: "select", id: "hang" });
  await assert.rejects(
    second.agent({ action: "play" }),
    /control_timeout|needs_user/,
  );
  assert.equal(second.mode, "private");
  await second.close();
  second = undefined;
  check(
    "remembered cookie reload in fresh browser; permanently hung media control times out and closes owned browser",
  );
  await api("/owner/forget", {}, credentials.ownerCapability);
  assert.equal(await vault.load(session.scope), undefined);
  assert.equal(session.mode, "private");
  check(
    "encrypted opt-in storage scoped by user/provider/host; concurrent browser isolation and forget cleanup",
  );
  console.log(
    JSON.stringify(
      { ...report, audioRms: rms, privateAudioRms: quiet, passed: true },
      null,
      2,
    ),
  );
} finally {
  await secondApp?.close();
  await second?.close();
  await app?.close();
  await browser?.close();
  if (fixture) await new Promise((r) => fixture.close(r));
  await rm(state, { recursive: true, force: true });
}
