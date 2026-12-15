// Real CLI library -> real local Canvas private draft/publish -> native headless
// capture -> isolated HTTP relay -> Chromium video decode. No physical devices.
// Start an isolated Web instance; pass --origin http://127.0.0.1:PORT.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { createDisplayRelay } from "../../../DisplayRelay/server.mjs";
const arg = (k, d) =>
  process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d;
const origin = arg("--origin", null);
assert(
  origin && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin),
  "isolated loopback origin required",
);
const { chromium } = await import(
  pathToFileURL(
    join(
      resolve(arg("--playwright", "Web/node_modules/@playwright/test")),
      "index.mjs",
    ),
  )
);
const state = mkdtempSync(join(tmpdir(), "cnl-")),
  sessionID = "named-library-e2e";
const binary = resolve(
  process.env.CANVAS_TEST_BINARY || "LocalConnector/cli/target/debug/canvas",
);
const env = {
  ...process.env,
  NOVA_LOCAL_STATE_DIR: state,
  NOVA_ORIGIN: origin,
  NOVA_DISPLAY_PRESENTATION_ORIGIN: origin,
  NOVA_DISPLAY_WEBRTC: "0",
};
const relay = createDisplayRelay({
  directory: join(state, "relay"),
  pollMS: 100,
});
const secret = () => randomBytes(32).toString("base64url");
let supervisor, browser, media;
function cli(command, args, allowFailure = false) {
  return new Promise((done, fail) => {
    const p = spawn(binary, [command], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    p.stdout.on("data", (b) => (out += b));
    p.stderr.resume();
    const timer = setTimeout(() => {
      p.kill("SIGKILL");
      fail(Error(command + " timed out"));
    }, 75000);
    p.on("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    p.on("exit", (code) => {
      clearTimeout(timer);
      try {
        const v = JSON.parse(out);
        if (!allowFailure)
          assert(
            code === 0 && v.ok === true,
            command + ": " + JSON.stringify(v),
          );
        done(v);
      } catch (e) {
        fail(e);
      }
    });
    p.stdin.end(JSON.stringify(args));
  });
}
const control = (name, args = {}, allowFailure = false) =>
  cli("display_control", { name, args }, allowFailure);
async function until(fn, ms = 60000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw last || Error("deadline");
}
try {
  await new Promise((r) => relay.server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + relay.server.address().port;
  const call = async (path, body = {}, token) => {
    const r = await fetch(base + "/display" + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: "Bearer " + token } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const v = await r.json();
    assert(v.ok, path);
    return v;
  };
  const device = (await call("/register", { installationKey: secret() }))
    .result;
  const display = {
    container: { width: 640, height: 360 },
    viewport: { width: 640, height: 360 },
    screen: { width: 640, height: 360 },
    devicePixelRatio: 1,
    suggestedBackingStore: { width: 640, height: 360 },
    physicalDpi: null,
  };
  const paired = await call("/session", { display }, device.deviceToken);
  const claim = (
    await call("/claim", {
      code: paired.pairing.code,
      claimKey: secret(),
      computer: "isolated library test",
    })
  ).result;
  mkdirSync(join(state, "display"), { mode: 0o700 });
  writeFileSync(
    join(state, "display/current.json"),
    JSON.stringify({
      ...claim,
      sessionID,
      origin: base,
      instance: secret(),
      chrome: process.env.NOVA_HOST_CHROME,
    }),
    { mode: 0o600 },
  );
  // Save before starting any renderer: the library is independent of it.
  const source =
    '<!doctype html><style>html,body{margin:0;background:#00e020;color:white}h1{font:36px sans-serif}</style><h1>Saved by name</h1><script>let n=0;setInterval(()=>document.querySelector("h1").textContent="Saved by name "+n++,200)</script>';
  const saved = await control("create_saved_component", {
    name: "saved-weather",
    title: "Library fixture",
    format: "html",
    source,
    state: { selected: 2 },
    data: { temp: 20 },
    operationID: "save",
    expectedRevision: 0,
  });
  assert.equal(saved.revision, 1);
  supervisor = spawn(binary, ["display_run"], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  supervisor.stderr.resume();
  let canvas = await until(async () => {
    const v = await control("get_canvas", {}, true);
    return v.ok && v.result?.canvasID ? v.result : null;
  });
  assert.equal(canvas.components.length, 0);
  const draft = (
    await control("show_component", {
      name: "saved-weather",
      operationID: "show",
      expectedRevision: canvas.revision,
    })
  ).result;
  assert(draft.draftID);
  assert.equal(
    (await control("get_canvas")).result.components.length,
    0,
    "show prepares privately",
  );
  // The existing native preview command intentionally pins its production origin.
  // Use a private Playwright tab for this loopback fixture, without weakening it.
  browser = await chromium.launch({
    executablePath: process.env.NOVA_HOST_CHROME,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  const privateDraft = (await control("read_draft", { draftID: draft.draftID }))
    .result;
  assert.equal(new URL(privateDraft.previewURL).origin, origin);
  const preview = await browser.newPage();
  await preview.goto(privateDraft.previewURL);
  try {
    await preview
      .getByText("Ready for review", { exact: false })
      .waitFor({ timeout: 30000 });
  } catch {
    throw Error(
      "Private preview status: " +
        (await preview.locator("[role=status]").innerText()),
    );
  }
  assert((await preview.screenshot()).length > 1000);
  await preview.close();
  assert.equal(
    (
      await control(
        "publish_draft",
        {
          draftID: draft.draftID,
          version: draft.version,
          operationID: "bad-publish",
          expectedRevision: canvas.revision,
        },
        true,
      )
    ).ok,
    false,
    "review is required",
  );
  const published = await control("publish_draft", {
    draftID: draft.draftID,
    version: draft.version,
    review: "structural",
    operationID: "publish",
    expectedRevision: canvas.revision,
  });
  assert.equal(published.result.receipt, "paint");
  canvas = (await control("get_canvas")).result;
  const live = await control("read_component", {
    componentID: canvas.focusedID,
  });
  assert.equal(live.result.source, source);
  assert.equal(live.result.state.selected, 2);
  await control("update_saved_component", {
    name: "saved-weather",
    source: "<h1>Unreviewed replacement</h1>",
    operationID: "edit",
    expectedRevision: 1,
  });
  assert.equal(
    (await control("read_component", { componentID: canvas.focusedID })).result
      .source,
    source,
    "save never publishes source changes",
  );
  const updatedDraft = (
    await control("show_component", {
      name: "saved-weather",
      operationID: "show-edited",
      expectedRevision: canvas.revision,
      componentID: canvas.focusedID,
    })
  ).result;
  assert(updatedDraft.draftID);
  assert.equal(
    (await control("read_component", { componentID: canvas.focusedID })).result
      .source,
    source,
    "showing changed source still requires review",
  );
  await control("discard_draft", {
    draftID: updatedDraft.draftID,
    version: updatedDraft.version,
    operationID: "discard",
    expectedRevision: canvas.revision,
  });
  const renamed = await control("update_saved_component", {
    name: "saved-weather",
    newName: "renamed-weather",
    operationID: "rename",
    expectedRevision: 2,
  });
  assert.equal(renamed.component.id, saved.component.id);
  await control("delete_saved_component", {
    name: "renamed-weather",
    operationID: "delete",
    expectedRevision: 3,
  });
  assert.equal(
    (await control("get_canvas")).result.focusedID,
    canvas.focusedID,
    "library deletion leaves live canvas unchanged",
  );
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
  await until(() => chunks.reduce((n, b) => n + b.length, 0) > 12000, 20000);
  await new Promise((r) => setTimeout(r, 2000));
  media.destroy();
  media = null;
  const receiver = await browser.newPage();
  await receiver.setContent("<video autoplay muted playsinline></video>");
  const bytes = Buffer.concat(chunks);
  const decoded = await receiver.evaluate(async (b64) => {
    const v = document.querySelector("video");
    v.src = URL.createObjectURL(
      new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], {
        type: "video/webm",
      }),
    );
    await v.play();
    await new Promise((done, fail) => {
      const timer = setTimeout(() => fail(Error("decode deadline")), 6000);
      v.requestVideoFrameCallback(() => {
        clearTimeout(timer);
        done();
      });
    });
    const c = document.createElement("canvas");
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    const g = c.getContext("2d");
    g.drawImage(v, 0, 0);
    const pixel = [...g.getImageData(c.width / 2, c.height / 2, 1, 1).data];
    const result = {
      width: c.width,
      height: c.height,
      pixel,
      decodedFrames: v.getVideoPlaybackQuality().totalVideoFrames,
    };
    v.pause();
    URL.revokeObjectURL(v.src);
    return result;
  }, bytes.toString("base64"));
  assert.equal(decoded.width, 640);
  assert.equal(decoded.height, 360);
  assert(
    decoded.pixel[1] > 150 && decoded.pixel[0] < 60,
    "receiver decodes the authored green page, not a placeholder",
  );
  assert(decoded.decodedFrames > 0);
  assert.equal(
    await receiver.locator("h1").count(),
    0,
    "thin receiver never executes component DOM/source",
  );
  const report = {
    passed: true,
    scope:
      "isolated real Canvas + native host + HTTP media + Chromium decoder; not physical hardware",
    savedBeforeRenderer: true,
    privateDraft: true,
    reviewRequired: true,
    sourceEditStayedPrivate: true,
    paintReceipt: true,
    renamePreservedID: true,
    deletePreservedLiveCanvas: true,
    bytes: bytes.length,
    decoded,
  };
  if (arg("--out", null))
    writeFileSync(arg("--out"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
} finally {
  media?.destroy();
  await browser?.close();
  if (supervisor) {
    writeFileSync(join(state, "display/stop"), "");
    try {
      await until(
        () => supervisor.exitCode !== null || supervisor.signalCode !== null,
        6000,
      );
    } catch {
      supervisor.kill("SIGTERM");
      try {
        await until(
          () => supervisor.exitCode !== null || supervisor.signalCode !== null,
          3000,
        );
      } catch {
        supervisor.kill("SIGKILL");
        await new Promise((r) => supervisor.once("exit", r));
      }
    }
  }
  await cli("host_stop", { sessionID }, true).catch(() => {});
  await relay.close();
  rmSync(state, { recursive: true, force: true });
}
