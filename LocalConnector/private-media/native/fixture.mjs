// Synthetic-only Mac-local fixture for real Safari/XCTest input. No real accounts.
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { MediaSession } from "../session.mjs";
import { FixtureOwnerAuth } from "../owner-auth.mjs";
import { serveSession } from "../server.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
const chrome = process.env.NOVA_HOST_CHROME;
async function verifyMuted(browser) {
  const cdp = await browser.newBrowserCDPSession();
  try {
    const result = await cdp.send("Browser.getBrowserCommandLine");
    if (!result.arguments.includes("--mute-audio"))
      throw Error("fixture_mute_required");
  } finally {
    await cdp.detach();
  }
}
const clip = await readFile("native-clip.webm");
let loginCount = 0,
  scrollCount = 0,
  hostClicks = [],
  loginAttempts = [],
  inputActions = [],
  resumeError = null,
  browser,
  session,
  app;
const fixture = createServer(async (req, res) => {
  if (req.url === "/clip.webm") {
    res.setHeader("content-type", "video/webm");
    return res.end(clip);
  }
  if (req.url?.startsWith("/host-click?")) {
    const p = new URL(req.url, "http://127.0.0.1").searchParams;
    hostClicks.push({
      x: Number(p.get("x")),
      y: Number(p.get("y")),
      width: Number(p.get("w")),
      height: Number(p.get("h")),
    });
    return res.end("ok");
  }
  if (req.url === "/scrolled") {
    scrollCount++;
    return res.end("ok");
  }
  if (req.url === "/login" && req.method === "POST") {
    let body = "";
    for await (const c of req) body += c;
    const p = new URLSearchParams(body);
    loginAttempts.push({
      userMatches: p.get("username") === "native-user",
      passwordMatches: p.get("password") === "synthetic-native-paste",
    });
    if (
      p.get("username") !== "native-user" ||
      p.get("password") !== "synthetic-native-paste"
    ) {
      res.statusCode = 403;
      return res.end("Rejected synthetic input");
    }
    loginCount++;
    res.writeHead(302, {
      location: "/player",
      "set-cookie": "fixture=synthetic; HttpOnly; SameSite=Strict",
    });
    return res.end();
  }
  if (
    req.url === "/player" &&
    req.headers.cookie?.includes("fixture=synthetic")
  ) {
    res.setHeader("content-type", "text/html");
    return res.end(
      '<style>body{margin:0;background:black}video{width:960px;height:540px}</style><video loop autoplay playsinline src="/clip.webm"></video>',
    );
  }
  res.setHeader("content-type", "text/html");
  res.end(
    '<style>body{margin:0;background:#ff00ff;height:1600px}form{padding:20px}input,button{display:block;width:400px;height:55px;font-size:24px}</style><form method="post" action="/login"><input name="username" placeholder="User"><input name="password" type="password" placeholder="Password"><button>Sign in</button></form><script>onscroll=()=>fetch("/scrolled");onclick=e=>fetch("/host-click?x="+e.clientX+"&y="+e.clientY+"&w="+innerWidth+"&h="+innerHeight)</script>',
  );
});
await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
const origin = "http://127.0.0.1:" + fixture.address().port;
const cap = () => randomBytes(32).toString("base64url");
const credentials = {
  ownerCapability: cap(),
  agentCapability: cap(),
  receiverCapability: cap(),
};
const diag = createServer(async (req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      loginCount,
      scrollCount,
      hostClicks,
      loginAttempts,
      inputActions,
      resumeError,
      mode: session?.mode,
      video: receiver
        ? await receiver
            .locator("video")
            .evaluate((v) => ({
              playing: !v.paused,
              width: v.videoWidth,
              blank: !v.srcObject,
              frames: v.getVideoPlaybackQuality().totalVideoFrames,
            }))
            .catch(() => null)
        : null,
    }),
  );
});
let receiver,
  startupComplete,
  stopping = false;
const startupDone = new Promise((resolve) => (startupComplete = resolve));
async function stop() {
  if (stopping) return;
  stopping = true;
  await startupDone;
  await app?.close();
  await session?.close();
  await browser?.close();
  fixture.closeAllConnections();
  fixture.close();
  diag.closeAllConnections();
  diag.close();
  process.exit(0);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
try {
  session = new MediaSession({
    scope: ["native-owner", "fixture", "host"],
    adapter: {
      controlledFixture: true,
      presentation: "trusted-fixture-whole-tab-v1",
      origin,
      startPath: "/login",
      playbackPaths: ["/player"],
      media: [{ id: "clip", title: "Synthetic clip", path: "/player" }],
    },
  });
  const input = session.privateInput.bind(session);
  session.privateInput = async (key, args) => {
    const result = await input(key, args);
    inputActions.push(args.action);
    return result;
  };
  const resume = session.resume.bind(session);
  session.resume = async (...args) => {
    try {
      return await resume(...args);
    } catch (e) {
      resumeError = e.code || "unknown";
      throw e;
    }
  };
  // Explicitly mute both owned browsers; native validation uses video-only media.
  await session.launch(
    {
      launchPersistentContext: async (path, options) => {
        const context = await chromium.launchPersistentContext(path, {
          ...options,
          ignoreDefaultArgs: options.ignoreDefaultArgs.filter(
            (arg) => arg !== "--mute-audio",
          ),
          args: [...options.args, "--mute-audio", "--enable-automation"],
        });
        try {
          await verifyMuted(context.browser());
          return context;
        } catch (error) {
          await context.close();
          throw error;
        }
      },
    },
    chrome,
  );
  app = await serveSession(session, {
    ...credentials,
    ownerAuth: new FixtureOwnerAuth({
      user: "native-owner",
      password: "synthetic-owner-password",
      ttlMs: 1200000,
    }),
  });
  browser = await chromium.launch({
    executablePath: chrome,
    headless: true,
    args: [
      "--autoplay-policy=no-user-gesture-required",
      "--mute-audio",
      "--enable-automation",
    ],
  });
  await verifyMuted(browser);
  const context = await browser.newContext({
    extraHTTPHeaders: {
      authorization: "Bearer " + credentials.receiverCapability,
    },
  });
  receiver = await context.newPage();
  await receiver.goto(app.origin + "/receiver");
  await new Promise((r) => diag.listen(0, "127.0.0.1", r));
  await writeFile(
    "native-ready.json",
    JSON.stringify({
      url: app.origin + "/takeover",
      diagnostics: "http://127.0.0.1:" + diag.address().port,
    }),
  );
  console.log("native-fixture-ready: both browser mute flags verified");
  startupComplete();
  setTimeout(stop, 1200000).unref();
} catch (e) {
  startupComplete();
  console.error("native-fixture-failed", e.code || e.name);
  await app?.close();
  await session?.close();
  await browser?.close();
  fixture.close();
  diag.close();
  process.exitCode = 1;
}
