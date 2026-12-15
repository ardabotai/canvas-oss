import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium, expect as browserExpect } from "@playwright/test";
import { it, expect } from "vitest";

it("composes a slot without resetting its parent and recovers the saved board read-only", async () => {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../script/board-fixture.mjs", import.meta.url))],
    { env: { ...process.env, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let diagnostics = "";
  child.stderr.on("data", (data) => (diagnostics += data));
  const browser = await chromium.launch({ headless: true });
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("Fixture startup timed out: " + diagnostics)),
        45000,
      );
      child.stdout.on("data", (data) => {
        const m = /http:\/\/127\.0\.0\.1:\d+/.exec(String(data));
        if (m) {
          clearTimeout(timer);
          resolve(m[0]);
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(Error("Fixture exited " + code + ": " + diagnostics));
      });
    });
    const page = await browser.newPage();
    await page.goto(origin);
    const parent = page.frameLocator(".stage > .component-surface > iframe");
    await browserExpect(parent.getByRole("textbox")).toBeVisible();
    await parent.getByRole("textbox").fill("keep me");
    await page
      .getByRole("button", { name: "Publish chart", exact: true })
      .click();
    const slot = page.frameLocator('[data-slot="chart"] iframe');
    await browserExpect(slot.locator("#amount")).toHaveText("7 mm");
    await browserExpect(page.getByRole("status")).toHaveText(
      "Painted revision 2",
    );
    await browserExpect(parent.getByRole("textbox")).toHaveValue("keep me");
    await page.getByRole("button", { name: "Update data" }).click();
    await browserExpect(slot.locator("#amount")).toHaveText("12 mm");
    await browserExpect(page.getByRole("status")).toHaveText(
      "Painted revision 3",
    );
    await browserExpect(parent.getByRole("textbox")).toHaveValue("keep me");
    await page
      .getByRole("button", { name: "Open saved offline board" })
      .click();
    await browserExpect(page.locator("#saved")).toContainText("Last saved");
    await browserExpect(slot.locator("#amount")).toHaveText("12 mm");
    expect(
      await page
        .locator("#board")
        .evaluate((el) => getComputedStyle(el).pointerEvents),
    ).toBe("none");
    await page.evaluate(() => navigator.serviceWorker.register("/sw.js"));
    // A missing precache asset must fail at worker activation, not hang until
    // the entire integration test times out.
    await page.waitForFunction(
      () => Boolean(navigator.serviceWorker.controller),
      undefined,
      { timeout: 15000 },
    );
    await page.context().setOffline(true);
    await page.reload();
    await browserExpect(slot.locator("#amount")).toHaveText("12 mm");
    await browserExpect(page.locator("#saved")).toContainText(
      "Content may be stale",
    );
    const cached = await page.evaluate(async () =>
      (
        await Promise.all(
          (await caches.keys()).map(async (key) =>
            (await (await caches.open(key)).keys()).map(
              (r) => new URL(r.url).pathname,
            ),
          ),
        )
      ).flat(),
    );
    expect(cached.sort()).toEqual(
      [
        "/offline.html",
        "/offline.js",
        "/brand/canvas/fonts/FragmentMono.woff2",
        "/brand/canvas/mark.svg",
        "/renderer/frame.js",
        "/renderer/frame.css",
        "/renderer/tokens.css",
        "/renderer/esbuild.wasm",
      ].sort(),
    );
    expect(
      cached.some(
        (path) => path.startsWith("/control") || path === "/appliance",
      ),
    ).toBe(false);
    await page.context().setOffline(false);
    await page.getByRole("link", { name: "Try again" }).click();
    await browserExpect(slot.locator("#amount")).toHaveText("12 mm");
  } finally {
    await browser.close();
    child.kill("SIGTERM");
  }
}, 90000);
