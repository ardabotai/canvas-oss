import { revealCanvasControls } from "./helpers/controls";
import { test, expect, type WebSocketRoute } from "@playwright/test";
import { PNG } from "pngjs";
import jsQR from "jsqr";

test("a released screen keeps its content and accepts one new agent via the rotating corner QR", async ({
  page,
  request,
}) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/control\/socket$/, (socket) => {
    socket.connectToServer();
    sockets.push(socket);
  });
  // Exercise production-length and denser links. Only the encoded origin
  // changes; the owner socket and all claim requests stay on the test server.
  let qrOrigin = "https://canvas.tests.test";
  // Keep the local service worker from bypassing the origin fixture in WebKit.
  await page.addInitScript(() => {
    if (window === window.top)
      Object.defineProperty(navigator.serviceWorker, "register", {
        value: async () => undefined,
      });
  });
  await page.route("**/control/owner", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), origin: qrOrigin },
    });
  });
  await page.clock.install();
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto("/");
  const claim = async (code: string, agentName: string) =>
    (
      await request.post("/control/claim_canvas", { data: { code, agentName } })
    ).json();
  const invoke = async (token: string, name: string, data = {}) =>
    (
      await request.post("/control/" + name, {
        headers: { Authorization: "Bearer " + token },
        data,
      })
    ).json();
  const link = await page.locator(".pair-link").getAttribute("href");
  const first = await claim(new URL(link!).hash.slice(1), "codex");
  const token = first.result.controlToken;
  const badge = page.locator(".corner-agent");
  await expect(badge).toContainText("codex");
  await expect(badge).toBeHidden();
  const created = await invoke(token, "create_component", {
    operationID: crypto.randomUUID(),
    expectedRevision: 0,
    title: "Clock",
    format: "html",
    source: "<h1>Still visible</h1>",
  });
  expect(created.ok).toBe(true);
  const content = page.frameLocator("iframe").getByRole("heading");
  // The committed frame replaces the candidate. Wait for its clock to load.
  await expect(page.locator(".loading")).toHaveCount(0);
  await expect(content).toBeVisible();
  await page.clock.fastForward(20_000);
  await expect(badge).toBeHidden();
  const state = await invoke(token, "get_canvas");
  const updated = await invoke(token, "set_component_data", {
    operationID: crypto.randomUUID(),
    expectedRevision: state.result.revision,
    componentID: state.result.focusedID,
    data: { time: "12:34" },
  });
  expect(updated.ok).toBe(true);
  await page.clock.fastForward(10_000);
  await expect(badge).toHaveCSS("opacity", "1");
  await page.mouse.move(200, 100);
  await expect(badge).toBeHidden();
  await page.clock.fastForward(30_000);
  await expect(badge).toBeVisible();
  const activity = await invoke(token, "set_agent_status", {
    operationID: crypto.randomUUID(),
    expectedRevision: updated.result.revision,
    status: "finished",
  });
  expect(activity.ok).toBe(true);
  await expect(badge).toBeHidden();
  await sockets[0].close({ code: 1011 });
  await expect.poll(() => sockets.length).toBe(2);
  await expect(badge).toContainText("codex");
  await expect(page.locator(".corner-pair")).toHaveCount(0);
  expect((await invoke(token, "disconnect_canvas")).ok).toBe(true);
  const corner = page.locator(".corner-pair");
  const scan = async () => {
    await expect(corner).toHaveCSS("opacity", "1");
    const png = PNG.sync.read(
      await corner.locator("img").screenshot({ scale: "css" }),
    );
    const decoded = jsQR(
      new Uint8ClampedArray(png.data),
      png.width,
      png.height,
    );
    expect(Boolean(decoded)).toBe(true);
    const url = new URL(decoded!.data);
    expect(url.origin === qrOrigin).toBe(true);
    return url.hash.slice(1);
  };
  await expect(corner).toBeAttached();
  await expect(corner).toBeHidden();
  await expect(content).toBeVisible();
  await page.clock.fastForward(30_000);
  const expired = await scan();
  expect((await corner.boundingBox())!.width).toBe(96);
  await page.setViewportSize({ width: 1280, height: 720 });
  expect((await corner.boundingBox())!.width).toBe(96);
  expect((await scan()) === expired).toBe(true);
  await expect(content).toBeVisible();
  await expect(badge).toHaveCount(0);
  expect((await invoke(token, "get_canvas")).error.code).toBe("unauthorized");
  await corner.click();
  await expect(page.locator(".pair-link")).toHaveCount(1);
  await page.getByRole("button", { name: "back to screen" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  qrOrigin =
    "https://longer-screen-pairing-host-for-high-density-tests.example.test";
  await page.clock.fastForward(30_000);
  await sockets[2].close({ code: 4001 });
  await expect.poll(() => sockets.length).toBe(4);
  const fresh = await scan();
  expect((await corner.locator("img").boundingBox())!.width).toBeGreaterThan(
    90,
  );
  expect(expired === fresh).toBe(false);
  expect((await claim(expired, "previous")).ok).toBe(false);
  const next = await claim(fresh, "claude");
  expect(next.ok).toBe(true);
  expect((await claim(fresh, "other")).ok).toBe(false);
  await expect(badge).toContainText("claude");
  await expect(corner).toHaveCount(0);
  await expect(content).toBeVisible();
  expect(
    (await invoke(next.result.controlToken, "get_canvas")).result.revision,
  ).toBe(2);
  await invoke(next.result.controlToken, "disconnect_canvas");
});

test("expired unclaimed QR rotates, rejects the old code, and the replacement can control the canvas", async ({
  page,
  request,
}) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/control\/socket$/, (socket) => {
    socket.connectToServer();
    sockets.push(socket);
  });
  await page.goto("/");
  await page.locator(".pair-more summary").click();
  const link = page.locator(".pair-link");
  await expect(link).toBeVisible();
  const initial = await link.getAttribute("href");
  // The human-readable code is chunked in fours and counts down to rotation.
  const code = page.locator(".pair-code");
  await expect(code).toBeVisible();
  const rawCode = new URL(initial!).hash.slice(1);
  expect(rawCode).toMatch(/^[2-9A-HJKMNP-Zabcdefghjkmnpqrstuvwxyz]{32}$/);
  expect(await code.textContent()).toBe(
    rawCode.replace(/(.{4})/g, "$1 ").trim(),
  );
  await expect(page.locator(".pair-countdown")).toContainText("new code in");
  // Only accelerate the transport expiry signal; claims, replacement sessions,
  // revocation and rendering use the real service. ExUnit checks actual expiry.
  await sockets[0].close({ code: 4001 });
  await expect(page.locator(".qr")).toBeVisible();
  await expect(link).not.toHaveAttribute("href", initial!);
  const replacement = await link.getAttribute("href");
  expect(sockets).toHaveLength(2);
  const expired = await request.post("/control/claim_canvas", {
    data: { code: new URL(initial!).hash.slice(1) },
  });
  expect(await expired.json()).toMatchObject({
    ok: false,
    error: { code: "code_unknown" },
  });
  const claim = await request.post("/control/claim_canvas", {
    data: { code: new URL(replacement!).hash.slice(1) },
  });
  const grant = await claim.json();
  expect(grant.ok).toBe(true);
  await expect(
    page.getByRole("heading", { name: "agent connected." }),
  ).toBeVisible();
  const created = await request.post("/control/create_component", {
    headers: { Authorization: `Bearer ${grant.result.controlToken}` },
    data: {
      operationID: "after-rotation",
      expectedRevision: 0,
      title: "Fresh connection",
      format: "html",
      source: "<h1>Ready to make something</h1>",
    },
  });
  expect(await created.json()).toMatchObject({
    ok: true,
    result: { receipt: "paint" },
  });
  await expect(
    page
      .frameLocator("iframe")
      .getByRole("heading", { name: "Ready to make something" }),
  ).toBeVisible();
  await expect(page.locator(".connected-empty")).toHaveCount(0);
});

test("claimed sessions resume automatically without re-pairing; explicit disconnect rotates the QR and revokes access", async ({
  page,
  request,
}) => {
  const sockets: WebSocketRoute[] = [];
  let creations = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/control/owner"))
      creations++;
  });
  await page.routeWebSocket(/\/control\/socket$/, (socket) => {
    socket.connectToServer();
    sockets.push(socket);
  });
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const link = await page.locator(".pair-link").getAttribute("href");
  const claim = await request.post("/control/claim_canvas", {
    data: { code: new URL(link!).hash.slice(1) },
  });
  const result = await claim.json();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  await expect(page.locator(".status")).toHaveText("connected");
  // Defensive check: even a spurious pairing-expired close cannot rotate a claimed grant.
  await sockets[0].close({ code: 4001 });
  await expect.poll(() => sockets.length).toBe(2);
  await expect(page.locator(".status")).toHaveText("connected");
  expect(creations).toBe(1);
  await expect(page.locator(".qr")).toHaveCount(0);
  await revealCanvasControls(page);
  await page
    .getByRole("button", { name: "Canvas controls", exact: true })
    .click();
  await page.getByRole("button", { name: "Reconnect", exact: true }).click();
  await expect.poll(() => sockets.length).toBe(3);
  await expect(page.locator(".status")).toHaveText("connected");
  expect(creations).toBe(1);
  await revealCanvasControls(page);
  await page
    .getByRole("button", { name: "Canvas controls", exact: true })
    .click();
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(page.locator(".qr")).toBeVisible();
  await expect(page.locator(".pair-link")).not.toHaveAttribute("href", link!);
  const check = await request.post("/control/get_canvas", {
    headers: { Authorization: "Bearer " + result.result.controlToken },
    data: {},
  });
  expect(check.status()).toBe(401);
});
