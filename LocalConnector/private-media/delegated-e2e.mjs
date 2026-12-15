import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createDisplayRelay } from "../../DisplayRelay/server.mjs";
import { createDelegatedHost } from "./delegated-host.mjs";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE ||
    "../../Web/node_modules/@playwright/test/index.mjs"
);
const secret = () => randomBytes(32).toString("base64url");
const directory = await mkdtemp(join(tmpdir(), "canvas-delegated-e2e-"));
const reservation = createServer();
await new Promise((r) => reservation.listen(0, "127.0.0.1", r));
const port = reservation.address().port;
await new Promise((r) => reservation.close(r));
const origin = `http://127.0.0.1:${port}`;
const relay = createDisplayRelay({
  directory,
  origin,
  pollMS: 200,
  leaseMS: 600000,
  operationMS: 10000,
});
await new Promise((r) => relay.server.listen(port, "127.0.0.1", r));
const executablePath = process.env.NOVA_HOST_CHROME || "/usr/bin/chromium";
let browser,
  host,
  worker,
  stopped = false,
  inner;
async function call(path, data = {}, token, extra = {}) {
  const r = await fetch(origin + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...extra,
    },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(25000),
  });
  return { status: r.status, ...(await r.json()) };
}
try {
  const device = (
    await call("/display/register", { installationKey: secret() })
  ).result;
  const pairInfo = await call("/display/session", {}, device.deviceToken);
  const pair = (
    await call("/display/claim", {
      code: pairInfo.pairing.code,
      claimKey: secret(),
      computer: "isolated-e2e",
    })
  ).result;
  const lease = secret(),
    hostHeaders = { "x-nova-host-lease": lease };
  const hc = (path, data = {}) =>
    call("/display/host/" + path, data, pair.hostToken, hostHeaders);
  await hc("open", { instance: lease });
  await hc("ready", {});
  browser = await chromium.launch({
    executablePath,
    chromiumSandbox: true,
    args: ["--mute-audio"],
  });
  const outer = await browser.newPage();
  await outer.setContent("<h1>Original dashboard</h1>");
  host = createDelegatedHost({
    chromium: {
      async launchPersistentContext(...args) {
        inner = await chromium.launchPersistentContext(...args);
        return inner;
      },
    },
    executablePath,
    driver: {
      async ready() {},
      async present(url) {
        await outer.goto(url);
      },
      async restore() {
        await outer.setContent("<h1>Original dashboard</h1>");
      },
    },
  });
  worker = (async () => {
    while (!stopped) {
      const v = await hc("private/next");
      if (v.result?.type !== "private") continue;
      let result;
      try {
        result = await host.command(v.result);
      } catch {
        result = { ok: false };
      }
      await hc("private/result", { id: v.result.id, result });
    }
  })();
  await new Promise((r) => setTimeout(r, 50));
  const issue = await call(
    "/display/control/request_control",
    {},
    pair.agentToken,
  );
  assert.equal(issue.ok, true);
  if (process.env.CANVAS_NATIVE_READY) {
    await writeFile(
      process.env.CANVAS_NATIVE_READY,
      JSON.stringify({ url: issue.result.url }),
      { mode: 0o600 },
    );
    await new Promise((resolve) => {
      process.once("SIGTERM", resolve);
      process.once("SIGINT", resolve);
    });
  } else {
    const phoneContext = await browser.newContext({
      viewport: { width: 402, height: 874 },
      isMobile: true,
      hasTouch: true,
    });
    const phone = await phoneContext.newPage();
    await phone.goto(issue.result.url);
    await phone.waitForFunction(() =>
      document
        .querySelector("#message")
        .textContent.startsWith("Private control:"),
    );
    assert.equal(new URL(phone.url()).hash, "");
    await phone.reload();
    await phone.waitForFunction(() =>
      document
        .querySelector("#message")
        .textContent.startsWith("Private control:"),
    );
    await phone.locator("#screen").waitFor();
    await phone.waitForFunction(
      () => document.querySelector("#screen").naturalWidth > 0,
    );
    assert.equal(
      (await call("/display/control/get_console", {}, pair.agentToken)).error
        .code,
      "private_control_active",
    );
    await phone.locator("#tab").click();
    await phone.locator("#typing").fill("SYNTHETIC-DELEGATED-INPUT");
    await phone.locator("#send").click();
    const privatePage = inner.pages().find((p) => p.url().endsWith("/pilot"));
    await privatePage.waitForFunction(
      () =>
        document.querySelector("textarea").value ===
        "SYNTHETIC-DELEGATED-INPUT",
    );
    assert.ok(!(await outer.content()).includes("SYNTHETIC-DELEGATED-INPUT"));
    assert.equal(
      await outer.locator("video").evaluate((v) => v.srcObject),
      null,
    );
    // The same URL is one-use, even in a fresh browser context.
    const attacker = await browser.newPage();
    await attacker.goto(issue.result.url);
    await attacker.waitForFunction(() =>
      document
        .querySelector("#message")
        .textContent.includes("expired, used, or invalid"),
    );
    await attacker.close();
    await phone.locator("#done").click();
    await phone.waitForFunction(
      () =>
        document.querySelector("#message").textContent ===
        "Control ended. Display resumed.",
    );
    assert.equal(await outer.locator("h1").textContent(), "Original dashboard");
    const next = await call(
      "/display/control/request_control",
      {},
      pair.agentToken,
    );
    assert.equal(next.ok, true);
    await phone.goto(next.result.url);
    await phone.waitForFunction(() =>
      document
        .querySelector("#message")
        .textContent.startsWith("Private control:"),
    );
    await phone.locator("#cancel").click();
    await phone.waitForFunction(
      () =>
        document.querySelector("#message").textContent ===
        "Control ended. Previous dashboard restored.",
    );
    assert.equal(await outer.locator("h1").textContent(), "Original dashboard");
    console.log(
      JSON.stringify({
        passed: true,
        scope:
          "real local relay, isolated host Chromium, mobile-emulated phone, outer browser; no real accounts or physical device",
        checks: [
          "paired-agent link",
          "single-use redemption",
          "browser cookie/reload capability",
          "private typed input only in isolated browser",
          "ordinary agent blocked",
          "public outer video blank",
          "Done and Cancel restore dashboard",
        ],
      }),
    );
  }
} finally {
  stopped = true;
  await worker?.catch(() => {});
  await host?.close();
  await browser?.close();
  await relay.close();
  await rm(directory, { recursive: true, force: true });
}
