import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { MediaSession } from "./session.mjs";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "../../Web/node_modules/@playwright/test/index.mjs"
);

test("saved localStorage seeds only the permitted origin once, without replay after logout", async () => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.setHeader("content-type", "text/html");
    res.end("<!doctype html><title>Synthetic provider</title>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  let context;
  const session = new MediaSession({
    scope: ["synthetic-owner", "fixture", "host"],
    adapter: {
      controlledFixture: true,
      presentation: "trusted-fixture-whole-tab-v1",
      origin,
      startPath: "/player",
      playbackPaths: ["/player"],
      media: [],
    },
    vault: {
      async load() {
        return { cookies: [], origins: [
          { origin, localStorage: [{ name: "login", value: "synthetic-old" }] },
          { origin: "http://127.0.0.1:1", localStorage: [{ name: "foreign", value: "must-not-seed" }] },
        ] };
      },
    },
  });
  try {
    await session.launch({
      async launchPersistentContext(path, options) {
        context = await chromium.launchPersistentContext(path, options);
        return context;
      },
    }, process.env.NOVA_HOST_CHROME || "/usr/bin/chromium");
    const page = context.pages().find((p) => p.url() === origin + "/player");
    assert.ok(page);
    assert.equal(await page.evaluate(() => localStorage.getItem("login")), "synthetic-old");
    assert.ok(!requests.some((url) => url.includes("__canvas_private_restore__")), "restore never contacts provider");
    assert.ok(!context.pages().some((p) => p.url().includes("__canvas_private_restore__")), "restore page is closed");
    assert.deepEqual((await context.storageState()).origins.map((entry) => entry.origin), [origin]);
    await page.evaluate(() => localStorage.setItem("login", "synthetic-rotated"));
    await page.reload();
    assert.equal(await page.evaluate(() => localStorage.getItem("login")), "synthetic-rotated");
    await page.evaluate(() => localStorage.removeItem("login"));
    await page.reload();
    assert.equal(await page.evaluate(() => localStorage.getItem("login")), null);
    await page.evaluate(async () => {
      const frame = document.createElement("iframe");
      frame.src = "/frame";
      const loaded = new Promise((resolve) => frame.onload = resolve);
      document.body.append(frame);
      await loaded;
    });
    assert.equal(await page.evaluate(() => localStorage.getItem("login")), null, "new iframe cannot resurrect logout state");
  } finally {
    await session.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
