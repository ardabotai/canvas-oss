import { revealCanvasControls } from "./helpers/controls";
import { test, expect } from "@playwright/test";

test("fullscreen button and F toggle the page without resizing the browser window", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "Real fullscreen qualification uses desktop Chromium.",
  );
  await page.goto("/");
  const enter = page.getByRole("button", {
    name: "Enter fullscreen",
    exact: true,
  });
  await enter.click();
  await expect(
    page.getByRole("button", { name: "Exit fullscreen", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(
    await page.evaluate(
      () => document.fullscreenElement === document.documentElement,
    ),
  ).toBe(true);
  await page.keyboard.press("f");
  await expect(enter).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("f");
  await expect(
    page.getByRole("button", { name: "Exit fullscreen", exact: true }),
  ).toBeVisible();
  // Browser-owned exits must synchronize the control too.
  await page.evaluate(() => document.exitFullscreen());
  await expect(enter).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Control+f");
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
});

test("F works inside generated components without stealing typing or synthetic events", async ({
  page,
  request,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "Real fullscreen qualification uses desktop Chromium.",
  );
  await page.goto("/");
  // The pairing link lives in a collapsed <details>; the QR signals readiness.
  await expect(page.locator(".qr")).toBeVisible();
  const link = page.locator(".pair-link");
  const code = new URL((await link.getAttribute("href"))!).hash.slice(1);
  const claim = await request.post("/control/claim_canvas", { data: { code } });
  const token = (await claim.json()).result.controlToken;
  const created = await request.post("/control/create_component", {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      operationID: crypto.randomUUID(),
      expectedRevision: 0,
      title: "Fullscreen keyboard",
      format: "html",
      source:
        '<button id="focus">Focus canvas</button><input aria-label="Notes"><div contenteditable="true" role="textbox" aria-label="Editor"></div>',
    },
  });
  expect((await created.json()).ok).toBe(true);
  const frame = page.frameLocator("iframe");
  await frame.getByRole("textbox", { name: "Notes", exact: true }).fill("f");
  await page.keyboard.press("f");
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
  await frame.getByRole("textbox", { name: "Editor", exact: true }).click();
  await page.keyboard.press("f");
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
  await frame.getByRole("button", { name: "Focus canvas" }).click();
  await page
    .frames()[1]
    .evaluate(() =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", bubbles: true }),
      ),
    );
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
  await page.keyboard.press("f");
  await expect(
    page.getByRole("button", { name: "Exit fullscreen", exact: true }),
  ).toBeVisible();
  await revealCanvasControls(page);
  await page
    .getByRole("button", { name: "Exit fullscreen", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Enter fullscreen", exact: true }),
  ).toBeVisible();
});

test("unsupported browsers keep a full-window canvas without a broken fullscreen button", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(document, "fullscreenEnabled", { get: () => false });
    Object.defineProperty(document, "webkitFullscreenEnabled", {
      get: () => false,
    });
  });
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Enter fullscreen", exact: true }),
  ).toHaveCount(0);
  const size = await page.locator(".nova").boundingBox();
  expect(size?.width).toBe(page.viewportSize()!.width);
  expect(size?.height).toBe(page.viewportSize()!.height);
});
