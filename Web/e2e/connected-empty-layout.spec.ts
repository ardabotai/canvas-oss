import { test, expect, type Page } from "@playwright/test";

async function connectedCopyOffset(page: Page) {
  return page.locator(".connected-empty").evaluate((element) => {
    const heading = element.querySelector("h1");
    const copy = element.querySelector(".ideas");
    if (!heading || !copy) throw new Error("connected-empty copy missing");
    const a = heading.getBoundingClientRect();
    const b = copy.getBoundingClientRect();
    const top = Math.min(a.top, b.top);
    const bottom = Math.max(a.bottom, b.bottom);
    const left = Math.min(a.left, b.left);
    const right = Math.max(a.right, b.right);
    return {
      x: (left + right) / 2 - innerWidth / 2,
      y: (top + bottom) / 2 - innerHeight / 2,
    };
  });
}

test("agent-connected idle copy is centered on the viewport", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const code = new URL(
    (await page.locator(".pair-link").getAttribute("href"))!,
  ).hash.slice(1);
  const claim = await request.post("/control/claim_canvas", { data: { code } });
  expect((await claim.json()).ok).toBe(true);
  await expect(
    page.getByRole("heading", { name: "agent connected.", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("tell your agent what you’d like to make."),
  ).toBeVisible();

  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 1920, height: 1080 },
  ]) {
    await page.setViewportSize(viewport);
    const offset = await connectedCopyOffset(page);
    expect(
      Math.abs(offset.x),
      `${viewport.width}x${viewport.height} horizontal`,
    ).toBeLessThan(24);
    expect(
      Math.abs(offset.y),
      `${viewport.width}x${viewport.height} vertical`,
    ).toBeLessThan(24);
  }

  // Chromecast Ultra ignores 100dvh, so the relative shell can collapse.
  await page.addStyleTag({ content: ".nova { height: auto !important; }" });
  const collapsed = await connectedCopyOffset(page);
  expect(Math.abs(collapsed.x), "collapsed-shell horizontal").toBeLessThan(24);
  expect(Math.abs(collapsed.y), "collapsed-shell vertical").toBeLessThan(24);
});
