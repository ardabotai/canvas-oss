import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  chromium,
  expect as browserExpect,
  type BrowserContext,
} from "@playwright/test";
import { it, expect } from "vitest";

it("restores only the committed board/state after a real browser restart, with stale status", async () => {
  const profile = await mkdtemp(join(tmpdir(), "canvas-recovery-"));
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../script/board-fixture.mjs", import.meta.url))],
    {
      env: { ...process.env, PORT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let diagnostics = "";
  child.stderr.on("data", (b) => {
    diagnostics = (diagnostics + b).slice(-2000);
  });
  let context: BrowserContext | undefined;
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("recovery fixture startup timed out")),
        30000,
      );
      child.once("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.once("exit", () => {
        clearTimeout(timer);
        reject(Error("recovery fixture exited: " + diagnostics));
      });
      child.stdout.on("data", (b) => {
        const m = /http:\/\/127\.0\.0\.1:\d+/.exec(String(b));
        if (m) {
          clearTimeout(timer);
          resolve(m[0]);
        }
      });
    });
    context = await chromium.launchPersistentContext(profile, {
      headless: true,
    });
    const page = await context.newPage();
    await page.goto(origin);
    await page.evaluate(() => {
      const id = "11111111-1111-4111-8111-111111111111";
      localStorage.setItem("nova.appliance.nova.tab", "recovery");
      localStorage.setItem(
        "nova.canvas.v2.recovery",
        JSON.stringify({
          version: 2,
          revision: 4,
          savedAt: 1234,
          focusedID: id,
          components: [
            {
              id,
              title: "Approved board",
              format: "html",
              version: 1,
              stateRevision: 2,
              state: { selection: "Tuesday" },
              data: { temperature: 12 },
              source:
                '<h1>Approved board</h1><p id="state"></p><p id="value"></p><script>document.querySelector("#state").textContent=nova.getState().selection;document.querySelector("#value").textContent=nova.getData().temperature;</script>',
            },
          ],
        }),
      );
      // Draft keys are outside the committed schema and cannot become fallback boards.
      localStorage.setItem(
        "nova.draft",
        JSON.stringify({ source: "UNAPPROVED" }),
      );
      (window as unknown as { draft: string }).draft = "UNAPPROVED";
    });
    await page.goto(origin + "/appliance");
    await browserExpect(
      page.frameLocator("iframe.component-frame").locator("#state"),
    ).toHaveText("Tuesday");
    const cdp = await context.newCDPSession(page);
    const crashed = page.waitForEvent("crash", { timeout: 10000 });
    void cdp.send("Page.crash").catch(() => {});
    await crashed;
    await context.close();
    context = await chromium.launchPersistentContext(profile, {
      headless: true,
    });
    const restored = await context.newPage();
    await restored.goto(origin + "/appliance");
    const frame = restored.frameLocator("iframe.component-frame");
    await browserExpect(frame.locator("h1")).toHaveText("Approved board");
    await browserExpect(frame.locator("#state")).toHaveText("Tuesday");
    await browserExpect(frame.locator("#value")).toHaveText("12");
    await browserExpect(restored.locator("#saved")).toContainText(
      "Content may be stale",
    );
    expect(
      await restored.evaluate(
        () => (window as unknown as { draft?: string }).draft,
      ),
    ).toBeUndefined();
    // Corrupt and future-version records fail closed instead of loading a draft.
    for (const value of ["{broken", '{"version":99}']) {
      await restored.evaluate(
        (v) => localStorage.setItem("nova.canvas.v2.recovery", v),
        value,
      );
      await restored.reload();
      await browserExpect(restored.locator("#saved")).toContainText(
        "could not load",
      );
      await browserExpect(
        restored.locator("iframe.component-frame"),
      ).toHaveCount(0);
    }
  } finally {
    await context?.close();
    child.kill("SIGTERM");
    await rm(profile, { recursive: true, force: true });
  }
}, 90000);
