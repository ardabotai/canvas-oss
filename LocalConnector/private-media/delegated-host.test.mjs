import test from "node:test";
import assert from "node:assert/strict";
import { createDelegatedHost } from "./delegated-host.mjs";
const { chromium } =
  await import("../../Web/node_modules/@playwright/test/index.mjs");
test("real isolated host takeover keeps private inputs out of outer renderer, restores on Done/expiry and retries failed restoration", async () => {
  const executablePath = process.env.NOVA_HOST_CHROME || "/usr/bin/chromium";
  const outer = await chromium.launch({
    executablePath,
    chromiumSandbox: true,
    args: ["--mute-audio"],
  });
  const page = await outer.newPage();
  let restores = 0,
    failRestore = false,
    clock = Date.now(),
    inner;
  const host = createDelegatedHost({
    chromium: {
      async launchPersistentContext(...args) {
        inner = await chromium.launchPersistentContext(...args);
        return inner;
      },
    },
    executablePath,
    now: () => clock,
    sessionMS: 5000,
    driver: {
      async ready() {},
      async present(url) {
        await page.goto(url);
      },
      async restore() {
        restores++;
        if (failRestore) throw Error("synthetic");
        await page.setContent("<h1>Original dashboard</h1>");
      },
    },
  });
  const command = (action, args = {}) =>
    host.command({ sessionID: "synthetic-session", action, args });
  try {
    await command("begin");
    assert.equal(host.status().active, true);
    assert.equal(await page.locator("#message").textContent(), "Private");
    const before = (await command("frame")).jpeg;
    // Tab navigation avoids assuming exact form coordinates across font versions.
    await command("input", { action: "key", key: "Tab" });
    await command("input", { action: "text", text: "SYNTHETIC-PRIVATE-NOTE" });
    const after = (await command("frame")).jpeg;
    assert.ok(Buffer.from(after, "base64").length > 1000);
    assert.notEqual(before, after);
    assert.equal(
      await inner
        .pages()
        .find((p) => p.url().endsWith("/pilot"))
        .locator("textarea")
        .inputValue(),
      "SYNTHETIC-PRIVATE-NOTE",
    );
    assert.ok(
      !JSON.stringify(await page.content()).includes("SYNTHETIC-PRIVATE-NOTE"),
    );
    assert.equal(
      await page.locator("video").evaluate((v) => v.srcObject),
      null,
    );
    assert.ok(!JSON.stringify(host.status()).includes("SYNTHETIC"));
    await command("done");
    assert.equal(await page.locator("h1").textContent(), "Original dashboard");
    await assert.rejects(command("frame"), /private_control_invalid/);
    await command("begin");
    clock += 5001;
    await host.tick();
    assert.equal(host.status().active, false);
    await command("begin");
    failRestore = true;
    await assert.rejects(command("cancel"));
    assert.equal(host.status().active, true);
    failRestore = false;
    await host.tick();
    assert.equal(host.status().active, false);
    assert.ok(restores >= 4);
    assert.deepEqual(await command("cancel"), { ok: true });
    await command("begin");
    await assert.rejects(
      host.command({ sessionID: "stale-session", action: "cancel" }),
      /private_control_invalid/,
    );
    await command("cancel");
  } finally {
    await host.close();
    await outer.close();
  }
});

test("startup deadline aborts delayed presentation before restoration and permits cancellation acknowledgment", async () => {
  let aborted = false,
    restored = false,
    late = false;
  const executablePath = process.env.NOVA_HOST_CHROME || "/usr/bin/chromium";
  const host = createDelegatedHost({
    chromium,
    executablePath,
    beginMS: 2000,
    driver: {
      async ready() {},
      async present(url, signal) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            late = true;
            resolve();
          }, 10000);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              aborted = true;
              reject(Error("aborted"));
            },
            { once: true },
          );
        });
      },
      async restore() {
        assert.equal(aborted, true);
        restored = true;
      },
    },
  });
  const start = Date.now();
  try {
    await assert.rejects(
      host.command({ sessionID: "deadline", action: "begin" }),
      /private_control_start_failed/,
    );
    assert.ok(Date.now() - start < 6000);
    assert.equal(restored, true);
    assert.equal(late, false);
    assert.deepEqual(
      await host.command({ sessionID: "deadline", action: "cancel" }),
      { ok: true },
    );
  } finally {
    await host.close();
  }
});
