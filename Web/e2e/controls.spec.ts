import { test, expect } from "@playwright/test";

test("full-screen canvas and agent dimensions remain stable while controls reveal and hide", async ({
  page,
  request,
  isMobile,
}) => {
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const footer = page.locator("footer.controls");
  await expect(footer).toHaveCSS("opacity", "1");
  const code = new URL(
    (await page.locator(".pair-link").getAttribute("href"))!,
  ).hash.slice(1);
  const claim = await request.post("/control/claim_canvas", { data: { code } });
  const token = (await claim.json()).result.controlToken;
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (
      await request.post(`/control/${name}`, {
        headers: { Authorization: `Bearer ${token}` },
        data: args,
      })
    ).json();
  const before = await call("get_canvas");
  const size = page.viewportSize()!;
  expect(before.result.display.container).toEqual(size);
  const created = await call("create_component", {
    operationID: crypto.randomUUID(),
    expectedRevision: before.result.revision,
    title: "Full screen",
    format: "html",
    source:
      "<style>body{background:#31544a}h1{margin:0}</style><h1>Entire canvas</h1>",
  });
  expect(created.ok, JSON.stringify(created)).toBe(true);
  await expect(page.frameLocator("iframe").getByRole("heading")).toBeVisible();
  await expect(footer).toHaveCSS("opacity", "0");
  expect(await page.locator("iframe").boundingBox()).toEqual({
    x: 0,
    y: 0,
    ...size,
  });
  const state = await call("get_canvas");
  expect(state.result.display.container).toEqual(size);
  const edge = page.getByRole("button", {
    name: "Show canvas controls",
    exact: true,
  });
  if (isMobile) await edge.tap();
  else {
    // Cross from inside the opaque sandbox to Nova's trusted edge target.
    await page.mouse.move(size.width / 2, size.height / 2);
    await page.mouse.move(size.width / 2, size.height - 5);
  }
  await expect(footer).toHaveCSS("opacity", "1");
  const revealed = await call("get_canvas");
  expect(revealed.result.display).toEqual(state.result.display);
  expect(revealed.result.revision).toBe(state.result.revision);
  await page
    .getByRole("button", { name: "Canvas controls", exact: true })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Canvas controls", exact: true }),
  ).toBeVisible();
  if (!isMobile) await page.mouse.move(size.width / 2, size.height / 2);
  await expect(footer).toHaveCSS("opacity", "1");
  await page.getByRole("button", { name: "Close", exact: true }).click();
  if (!isMobile) await page.mouse.move(size.width / 2, size.height / 2);
  await expect(footer).toHaveCSS("opacity", "0", { timeout: 5000 });
  if (!isMobile) {
    // Keyboard users can tab out of component content to the reveal control.
    await page.frameLocator("iframe").getByRole("heading").click();
    await page.keyboard.press("Tab");
    await expect(edge).toBeFocused();
    await expect(footer).toHaveCSS("opacity", "1");
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("button", { name: "Enter fullscreen", exact: true }),
    ).toBeFocused();
    await page.frameLocator("iframe").getByRole("heading").click();
    await expect(footer).toHaveCSS("opacity", "0");
  }
  await page.setViewportSize({ width: 960, height: 640 });
  expect((await call("get_canvas")).result.display.container).toEqual({
    width: 960,
    height: 640,
  });
  const current = await call("get_canvas");
  expect(
    (
      await call("delete_component", {
        operationID: crypto.randomUUID(),
        expectedRevision: current.result.revision,
        componentID: current.result.focusedID,
      })
    ).ok,
  ).toBe(true);
  await expect(footer).toHaveCSS("opacity", "1");
  await expect(edge).toHaveCount(0);
  await call("disconnect_canvas");
});

test("agent guidance consistently describes the entire canvas and overlay controls", async ({
  request,
}) => {
  for (const path of ["/agent", "/SKILL.md"]) {
    const response = await request.get(path);
    expect(await response.text()).toContain("do not subtract a footer");
  }
  const spec = await (await request.get("/agent.json")).json();
  expect(spec.display.guidance).toContain("full available canvas");
  expect(spec.display.guidance).toContain("do not reserve footer space");
  expect(spec.endpoints.get_canvas.description).toContain(
    "full available canvas",
  );
});
