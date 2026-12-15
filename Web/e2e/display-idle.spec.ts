import { test, expect } from "@playwright/test";
import { DISPLAY_IDLE_MS } from "../lib/display-idle";
import { dismissDisplayIdle } from "./helpers/controls";

test("pairing keeps the pointer and fullscreen tip until a living canvas is showing", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const fullscreen = page.locator(".fullscreen-toggle");
  if (await fullscreen.count())
    await expect(fullscreen).toHaveAttribute("title", "Fullscreen (F)");
  await page.waitForTimeout(DISPLAY_IDLE_MS + 500);
  await expect(page.locator("main.nova")).not.toHaveAttribute(
    "data-display-idle",
  );
  await expect(page.locator(".display-idle-shield")).toHaveCount(0);
});

test("display canvas drops component chrome titles and hides the cursor after idle", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const code = new URL(
    (await page.locator(".pair-link").getAttribute("href"))!,
  ).hash.slice(1);
  const claim = await request.post("/control/claim_canvas", { data: { code } });
  const token = (await claim.json()).result.controlToken;
  const created = await request.post("/control/create_component", {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      operationID: crypto.randomUUID(),
      expectedRevision: 0,
      title: "Boston weather",
      format: "html",
      source: "<h1>Boston</h1>",
    },
  });
  expect((await created.json()).ok).toBe(true);
  const frame = page.locator("iframe.component-frame");
  await expect(
    page.frameLocator("iframe.component-frame").getByRole("heading", {
      name: "Boston",
    }),
  ).toBeVisible();
  await expect(frame).toHaveAttribute("aria-label", "Boston weather");
  await expect(frame).not.toHaveAttribute("title");
  const fullscreen = page.locator(".fullscreen-toggle");
  if (await fullscreen.count())
    await expect(fullscreen).not.toHaveAttribute("title");
  await expect(page.locator("main.nova")).toHaveAttribute(
    "data-display-idle",
    "true",
    { timeout: DISPLAY_IDLE_MS + 2000 },
  );
  await expect(page.locator(".display-idle-shield")).toBeVisible();
  expect(
    await page
      .locator("main.nova")
      .evaluate((el) => getComputedStyle(el).cursor),
  ).toBe("none");
  await dismissDisplayIdle(page);
  await expect(page.locator("main.nova")).not.toHaveAttribute(
    "data-display-idle",
  );
  await expect(frame).not.toHaveAttribute("title");
});
