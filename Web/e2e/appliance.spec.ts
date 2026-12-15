import { test, expect } from "./analytics-fixture";

test("appliance HTML is not cached", async ({ request }) => {
  const response = await request.get("/appliance");
  expect(response.ok()).toBe(true);
  const cacheControl = response.headers()["cache-control"] ?? "";
  expect(cacheControl).toMatch(/no-store/i);
  expect(cacheControl).not.toMatch(/s-maxage=31536000/);
  expect(response.headers()["x-nextjs-cache"]).not.toBe("HIT");
});

test("appliance canvas retains its grant and components after all tabs close", async ({
  context,
  page,
  request,
}) => {
  await page.goto("/appliance");
  await expect(page.locator(".qr")).toBeVisible();
  // Cast Streaming /appliance is already fullscreen on the TV — no Fullscreen [F].
  // Keep ··· so the owner can Disconnect/Reconnect without the agent.
  await expect(page.getByRole("button", { name: /Fullscreen/i })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("button", { name: "Canvas controls" }),
  ).toHaveCount(1);
  const code = new URL(
    (await page.locator(".pair-link").getAttribute("href"))!,
  ).hash.slice(1);
  const claimed = await request.post("/control/claim_canvas", {
    data: { code },
  });
  const token = (await claimed.json()).result.controlToken;
  const invoke = async (name: string, args = {}) =>
    (
      await request.post(`/control/${name}`, {
        headers: { Authorization: `Bearer ${token}` },
        data: args,
      })
    ).json();
  await expect(page.locator(".qr")).toHaveCount(0);
  const state = await invoke("get_canvas");
  expect(
    (
      await invoke("create_component", {
        operationID: crypto.randomUUID(),
        expectedRevision: state.result.revision,
        title: "Persistent appliance",
        format: "html",
        source: "<h1>Saved on this device</h1>",
      })
    ).ok,
  ).toBe(true);
  const before = await page.evaluate(() =>
    localStorage.getItem("nova.appliance.nova.owner"),
  );
  expect(before).toBeTruthy();
  await page.close();
  const restored = await context.newPage();
  await restored.goto("/appliance");
  await expect.poll(async () => (await invoke("get_canvas")).ok).toBe(true);
  expect((await invoke("get_canvas")).result.components[0].title).toBe(
    "Persistent appliance",
  );
  expect(
    await restored.evaluate(() =>
      localStorage.getItem("nova.appliance.nova.owner"),
    ),
  ).toBe(before);
  await expect(restored.locator(".qr")).toHaveCount(0);
  const ordinary = await context.newPage();
  await ordinary.goto("/");
  await expect(ordinary.locator(".qr")).toBeVisible();
  expect(
    await ordinary.evaluate(() => sessionStorage.getItem("nova.owner")),
  ).not.toBe(before);
});

test("a second appliance window cannot steal or overwrite the active grant", async ({
  context,
  page,
}) => {
  await page.goto("/appliance");
  await expect(page.locator(".qr")).toBeVisible();
  const owner = await page.evaluate(() =>
    localStorage.getItem("nova.appliance.nova.owner"),
  );
  const duplicate = await context.newPage();
  await duplicate.goto("/appliance");
  await expect(
    duplicate.getByText(
      "This appliance canvas is already open in another window.",
    ),
  ).toBeVisible();
  expect(
    await page.evaluate(() =>
      localStorage.getItem("nova.appliance.nova.owner"),
    ),
  ).toBe(owner);
});
