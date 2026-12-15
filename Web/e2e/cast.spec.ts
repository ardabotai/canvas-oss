import type { Page } from "@playwright/test";
import { test, expect } from "./analytics-fixture";
import {
  CAST_SENDER_URL,
  CAST_RECEIVER_URL,
  CAST_NAMESPACE,
} from "../lib/cast";
import { CAST_RECEIVER_BOOT } from "../lib/cast-receiver-boot";
import { CAST_RECEIVER_CACHE_CONTROL } from "../cast-receiver-html.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

test.use({ serviceWorkers: "block" });
// Real installed desktop Chrome and real Canvas HTTP/Elixir/WebSocket/rendering.
// Only Google's discovery/receiver transport is simulated; this is not hardware proof.
async function senderSDK(page: Page, initial = "NO_DEVICES_AVAILABLE") {
  await page.route(CAST_SENDER_URL, (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: `
    let state=${JSON.stringify(initial)}, current=null, listener=null;
    const events=new Set();
    const session={getCastDevice:()=>({friendlyName:'Test TV'}),
      sendMessage:async(ns,m)=>window.castToReceiver?.(m),
      addMessageListener:(ns,fn)=>listener=fn, removeMessageListener:()=>listener=null};
    window.castFixture={
      setState(s){state=s;events.forEach(fn=>fn());},
      receive(m){listener?.('${CAST_NAMESPACE}',JSON.stringify(m));},
      reject:null, requests:0, userGesture:false,
      stop(){current=null;state='NOT_CONNECTED';events.forEach(fn=>fn());}
    };
    const context={setOptions:o=>window.castFixture.options=o,getCastState:()=>state,getCurrentSession:()=>current,
      requestSession(){window.castFixture.requests++;window.castFixture.userGesture=navigator.userActivation.isActive;
        if(window.castFixture.reject)return Promise.reject(window.castFixture.reject);
        current=session;state='CONNECTED';events.forEach(fn=>fn());return Promise.resolve();},
      endCurrentSession:()=>window.castFixture.stop(),addEventListener:(e,fn)=>events.add(fn),removeEventListener:(e,fn)=>events.delete(fn)};
    window.cast={framework:{CastContext:{getInstance:()=>context},CastContextEventType:{CAST_STATE_CHANGED:'state',SESSION_STATE_CHANGED:'session'}}};
    window.__onGCastApiAvailable(true);
  `,
    }),
  );
}

test("instruction follows available destinations and picker keeps user activation", async ({
  page,
}) => {
  await senderSDK(page);
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Cast to your TV", exact: true }),
  ).toHaveCount(0);
  await page.waitForFunction(() => !!(window as any).castFixture);
  await page.evaluate(() =>
    (window as any).castFixture.setState("NOT_CONNECTED"),
  );
  const button = page.getByRole("button", {
    name: "Cast to your TV",
    exact: true,
  });
  await expect(button).toBeVisible();
  for (const [width, height] of [
    [1024, 600],
    [1280, 720],
    [1920, 1080],
  ]) {
    await page.setViewportSize({ width, height });
    const heading = await page.locator(".pairing h1").boundingBox();
    const qr = await page.locator(".qr").boundingBox();
    expect(
      heading!.y + heading!.height <= qr!.y ||
        heading!.x + heading!.width <= qr!.x,
    ).toBe(true);
    expect(heading!.x + heading!.width).toBeLessThanOrEqual(width);
    expect(heading!.y + heading!.height).toBeLessThanOrEqual(height);
  }
  await page.evaluate(() => ((window as any).castFixture.reject = "cancel"));
  await button.click();
  await expect(page.locator("aside.notice")).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as any).castFixture.userGesture),
  ).toBe(true);
  await page.evaluate(
    () => ((window as any).castFixture.reject = "receiver_unavailable"),
  );
  await button.click();
  await expect(page.locator("aside.notice")).toContainText("Could not connect");
  await page.evaluate(() =>
    (window as any).castFixture.setState("NO_DEVICES_AVAILABLE"),
  );
  await expect(button).toHaveCount(0);
  await expect(page.locator(".pair-step").first()).toContainText(
    "cast this Chrome tab to a TV",
  );
});

test("missing configuration or failed SDK shows Chrome tab-casting instructions", async ({
  page,
}) => {
  await page.route("**/control/cast-config", (route) =>
    route.fulfill({ json: { appID: null } }),
  );
  let loads = 0;
  await page.route(CAST_SENDER_URL, (route) => {
    loads++;
    return route.abort();
  });
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  expect(loads).toBe(0);
  await expect(page.locator(".pair-step").first()).toContainText(
    "cast this Chrome tab to a TV",
  );
  await page.unroute("**/control/cast-config");
  await page.reload();
  await expect.poll(() => loads).toBe(1);
  await expect(page.locator(".qr")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Cast to your TV", exact: true }),
  ).toHaveCount(0);
});

test("mobile and non-Chrome browsers never load Cast or change the instruction", async ({
  browser,
}) => {
  for (const userAgent of [
    "Mozilla/5.0 (iPhone) CriOS/140 Mobile Safari/605",
    "Mozilla/5.0 (Linux; Android 15) Chrome/140 Mobile Safari/537",
    "Mozilla/5.0 Firefox/140",
    "Mozilla/5.0 Chrome/140 Edg/140",
  ]) {
    const context = await browser.newContext({
      userAgent,
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    let loads = 0;
    await page.route(CAST_SENDER_URL, (route) => {
      loads++;
      return route.abort();
    });
    await page.goto("/");
    await expect(page.locator(".qr")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Cast to your TV", exact: true }),
    ).toHaveCount(0);
    expect(loads).toBe(0);
    await expect(page.locator(".pair-step").first()).toContainText(
      "Set this screen to fullscreen",
    );
    await expect(page.locator(".pair-step").first()).not.toContainText(
      "cast this Chrome tab to a TV",
    );
    await context.close();
  }
});

test("cast receiver HTML runs sync CAF boot before Next chunks and is not cached", async ({
  request,
}) => {
  for (const path of ["/cast", `/cast?boot=${CAST_RECEIVER_BOOT}`]) {
    const response = await request.get(path);
    expect(response.ok(), path).toBe(true);
    expect(response.headers()["cache-control"]).toBe(
      CAST_RECEIVER_CACHE_CONTROL,
    );
    const html = await response.text();
    const opened = html.match(/<head[^>]*>/i);
    expect(opened, path).toBeTruthy();
    const boot = html.indexOf("<script data-nova-cast-early=");
    const head = html.indexOf('id="nova-cast-receiver-head"');
    const start = html.indexOf('id="nova-cast-receiver-start"');
    const next = html.search(/<script[^>]+src="\/_next\//);
    expect(boot, path).toBe(html.indexOf(opened![0]) + opened![0].length);
    expect(head, path).toBeGreaterThan(boot);
    expect(start, path).toBeGreaterThan(head);
    expect(next, path).toBeGreaterThan(start);
    expect(html).toContain("throwIfAborted");
    expect(html).toContain(CAST_RECEIVER_URL);
  }
});

test("TV receives separate pairing, agent writes React and HTML via HTTP/MCP, reload resumes", async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const tv = await context.newPage();
  const tvErrors: string[] = [];
  tv.on("pageerror", (error) => tvErrors.push(error.message));
  await senderSDK(page, "NOT_CONNECTED");
  await tv.route(CAST_RECEIVER_URL, (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: `
    let listener;
    window.receiverFixture={receive:m=>listener?.({senderId:'desktop',data:m})};
    window.cast={framework:{CastReceiverContext:{getInstance:()=>({
      start:o=>window.receiverFixture.options=o,getSenders:()=>[{id:'desktop'}],
      sendCustomMessage:(ns,id,m)=>{if(window.receiverFixture.disconnected)throw Error('Sender left');return window.castToSender(m);},
      addCustomMessageListener:(ns,fn)=>listener=fn,removeCustomMessageListener:()=>listener=null
    })}}};
  `,
    }),
  );
  await page.exposeFunction("castToReceiver", async (message: unknown) => {
    if (tv.url().endsWith("/cast"))
      await tv.evaluate(
        (m) => (window as any).receiverFixture?.receive(m),
        message,
      );
  });
  await tv.exposeFunction("castToSender", async (message: unknown) => {
    await page.evaluate((m) => (window as any).castFixture.receive(m), message);
  });
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const desktopLink = await page.locator(".pair-link").getAttribute("href");
  await page
    .getByRole("button", { name: "Cast to your TV", exact: true })
    .click();
  await tv.goto("/cast");
  await expect(tv.locator(".qr")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Canvas is on Test TV" }),
  ).toBeVisible();
  const tvLink = await tv.locator(".pair-link").getAttribute("href");
  expect(tvLink).not.toBe(desktopLink);
  await expect(page.locator(".pair-link")).toHaveAttribute("href", tvLink!);
  const claim = await request.post("/control/claim_canvas", {
    data: { code: new URL(tvLink!).hash.slice(1) },
  });
  const token = (await claim.json()).result.controlToken;
  await expect(page.getByRole("status")).toContainText("Agent connected");
  const invoke = async (name: string, args: Record<string, unknown> = {}) =>
    (
      await request.post(`/control/${name}`, {
        headers: { Authorization: `Bearer ${token}` },
        data: args,
      })
    ).json();
  const canvas = await invoke("get_canvas");
  expect(canvas.ok).toBe(true);
  expect(canvas.result.media).toEqual({
    inlineProviders: ["YouTube", "Vimeo"],
    externalPlayback: false,
    slots: [],
  });
  const created = await invoke("create_component", {
    operationID: crypto.randomUUID(),
    expectedRevision: canvas.result.revision,
    title: "TV HTML",
    format: "html",
    source: '<h1 id="hello">Welcome TV</h1>',
  });
  expect(created.ok, JSON.stringify(created)).toBe(true);
  await expect(
    tv.frameLocator("iframe").getByRole("heading", { name: "Welcome TV" }),
  ).toBeVisible();
  const client = new Client({ name: "cast-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseURL)),
  );
  const state = await invoke("get_canvas");
  const result = await client.callTool({
    name: "update_component",
    arguments: {
      controlToken: token,
      operationID: crypto.randomUUID(),
      expectedRevision: state.result.revision,
      componentID: state.result.focusedID,
      title: "TV React",
      format: "react",
      source: "export default function Tool(){return <h1>React on TV</h1>}",
    },
  });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  await expect(
    tv.frameLocator("iframe").getByRole("heading", { name: "React on TV" }),
  ).toBeVisible();
  const current = await invoke("get_canvas");
  const scripted = await invoke("execute_script", {
    operationID: crypto.randomUUID(),
    expectedRevision: current.result.revision,
    componentID: current.result.focusedID,
    script:
      'document.querySelector("h1").textContent="Live TV action";return {done:true}',
  });
  expect(scripted.ok, JSON.stringify(scripted)).toBe(true);
  await expect(
    tv.frameLocator("iframe").getByRole("heading", { name: "Live TV action" }),
  ).toBeVisible();
  await tv.reload();
  await expect(
    tv.frameLocator("iframe").getByRole("heading", { name: "React on TV" }),
  ).toBeVisible();
  expect((await invoke("get_canvas")).ok).toBe(true);
  await client.close();
  // Scope error capture to departure; Playwright's service-worker-blocking
  // injection reports unrelated SecurityErrors in opaque component frames.
  tvErrors.length = 0;
  // A receiver send racing with sender departure must not crash Canvas's effects.
  await tv.evaluate(() => {
    (window as any).receiverFixture.disconnected = true;
  });
  await invoke("disconnect_canvas");
  await expect(tv.locator(".status")).toHaveText("Disconnected");
  expect(tvErrors).toEqual([]);
  await page.getByRole("button", { name: "Stop casting", exact: true }).click();
  await expect(page.locator(".qr")).toBeVisible();
  await tv.close();
});
