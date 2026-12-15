import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium, expect as browserExpect } from "@playwright/test";
import { it, expect } from "vitest";

it("the actual component state API waits for async persistence and propagates failure", async () => {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../script/board-fixture.mjs", import.meta.url))],
    {
      env: { ...process.env, PORT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(Error("State fixture startup timeout")),
        30000,
      );
      child.once("error", (e) => {
        clearTimeout(timeout);
        reject(e);
      });
      child.once("exit", () => {
        clearTimeout(timeout);
        reject(Error("State fixture exited"));
      });
      child.stdout.on("data", (b) => {
        const m = /http:\/\/127\.0\.0\.1:\d+/.exec(String(b));
        if (m) {
          clearTimeout(timeout);
          resolve(m[0]);
        }
      });
    });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.goto(origin);
    await browserExpect(page.getByRole("status")).toHaveText(
      "Painted revision 1",
    );
    await page.evaluate(() => {
      const w = window as any;
      w.__fixtureSave = () =>
        new Promise<number>((resolve, reject) => {
          w.finishSave = resolve;
          w.failSave = reject;
          w.saveStarted = true;
        });
    });
    const childFrame = page.frames().find((f) => f.parentFrame());
    expect(childFrame).toBeDefined();
    await childFrame!.evaluate(() => {
      const w = window as any;
      w.saveResult = "pending";
      void w.nova.setState({ day: "Tuesday" }).then(
        () => (w.saveResult = "saved"),
        () => (w.saveResult = "error"),
      );
    });
    await page.waitForFunction(() => (window as any).saveStarted === true);
    expect(await childFrame!.evaluate(() => (window as any).saveResult)).toBe(
      "pending",
    );
    await page.evaluate(() => (window as any).finishSave(1));
    await childFrame!.waitForFunction(
      () => (window as any).saveResult === "saved",
    );
    await page.reload();
    await browserExpect(page.getByRole("status")).toHaveText(
      "Painted revision 1",
    );
    await page.evaluate(() => {
      (window as any).__fixtureSave = async () => {
        throw Error("checkpoint unavailable");
      };
    });
    const failedFrame = page.frames().find((f) => f.parentFrame())!;
    await failedFrame.evaluate(() => {
      const w = window as any;
      w.saveResult = "pending";
      void w.nova.setState({ day: "Wednesday" }).then(
        () => (w.saveResult = "saved"),
        () => (w.saveResult = "error"),
      );
    });
    await failedFrame.waitForFunction(
      () => (window as any).saveResult === "error",
    );
  } finally {
    await browser?.close();
    const exited = new Promise<void>((resolve) =>
      child.once("exit", () => resolve()),
    );
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await exited;
    }
  }
}, 45000);
