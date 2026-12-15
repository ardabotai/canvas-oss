import {
  clickThroughIdle,
  hoverThroughIdle,
  revealCanvasControls,
} from "./helpers/controls";
import {
  test,
  expect,
  type Page,
  type APIRequestContext,
} from "@playwright/test";
import { randomBytes } from "node:crypto";
import { PNG } from "pngjs";
import jsQR from "jsqr";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const origin = process.env.NOVA_TEST_ORIGIN || "http://127.0.0.1:3100";
async function pairing(page: Page) {
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  return new URL(
    (await page.locator(".pair-link").getAttribute("href")) as string,
  ).hash.slice(1);
}
async function claim(page: Page, request: APIRequestContext) {
  const code = await pairing(page);
  const r = await request.post("/control/claim_canvas", { data: { code } });
  expect(r.ok()).toBe(true);
  const token = (await r.json()).result.controlToken;
  await expect(page.locator(".qr")).toHaveCount(0);
  return token;
}
async function call(
  request: APIRequestContext,
  token: string,
  name: string,
  args: any = {},
) {
  return (
    await request.post(`/control/${name}`, {
      headers: { Authorization: `Bearer ${token}` },
      data: args,
    })
  ).json();
}
async function canvas(request: APIRequestContext, token: string) {
  const r = await call(request, token, "get_canvas");
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.result;
}
async function mutate(
  request: APIRequestContext,
  token: string,
  name: string,
  args: any,
) {
  const c = await canvas(request, token);
  const r = await call(request, token, name, {
    operationID: crypto.randomUUID(),
    expectedRevision: c.revision,
    ...args,
  });
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.result;
}
const html =
  '<h1>My counter</h1><button id="counter">Count 0</button><output id="data"></output><script>function draw(){document.querySelector("#counter").textContent="Count "+(nova.getState().count||0);document.querySelector("#data").textContent=nova.getData().message||""}draw();document.querySelector("#counter").onclick=async()=>{await nova.setState({count:(nova.getState().count||0)+1});draw()};window.addEventListener("nova:state",draw);window.addEventListener("nova:data",draw);</script>';
const react = `import React from 'react';import {Screen} from '@nova/components';export default function Tool({state,data,actions}){return <Screen><h1>React counter</h1><button onClick={()=>actions.setState({count:(state.count||0)+1})}>Count {state.count||0}</button><p>{data.message||''}</p></Screen>}`;
test("agent display metrics measure the empty and rendered container and refresh after resize", async ({
  page,
  request,
}) => {
  const token = await claim(page, request);
  const measure = () =>
    page.locator(".canvas").evaluate((element) => {
      const { width, height } = element.getBoundingClientRect();
      return {
        container: { width, height },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        screen: { width: screen.width, height: screen.height },
        devicePixelRatio: window.devicePixelRatio,
        suggestedBackingStore: {
          width: Math.round(width * window.devicePixelRatio),
          height: Math.round(height * window.devicePixelRatio),
        },
        physicalDpi: null,
      };
    });
  const empty = await canvas(request, token);
  expect(empty.display).toEqual(await measure());
  expect(empty.display.container.height).toBe(empty.display.viewport.height);
  expect(empty.display.container.width).toBeGreaterThan(0);
  expect(empty.display.container.height).toBeGreaterThan(0);
  await mutate(request, token, "create_component", {
    title: "Display check",
    format: "html",
    source: "<h1>Readable display</h1>",
  });
  expect((await canvas(request, token)).display).toEqual(await measure());
  const revision = (await canvas(request, token)).revision;
  await page.setViewportSize({ width: 960, height: 640 });
  await expect
    .poll(async () => (await canvas(request, token)).display.container.width)
    .toBe(960);
  const resized = await canvas(request, token);
  expect(resized.revision).toBe(revision);
  expect(resized.display).toEqual(await measure());
  // Prove the reported area is measured, rather than inferred from viewport size.
  await page.locator(".canvas").evaluate((element) => {
    (element as HTMLElement).style.width = "713px";
  });
  expect((await canvas(request, token)).display.container.width).toBe(713);
  await call(request, token, "disconnect_canvas");
});
test("React and HTML screens prevent page and nested-panel scrolling", async ({
  page,
  request,
}) => {
  const token = await claim(page, request);
  for (const format of ["html", "react"]) {
    const source =
      format === "html"
        ? '<style>body{height:3000px!important;overflow:auto!important}#panel{width:200px;height:100px;overflow:scroll!important}</style><h1>Fixed screen</h1><div id="panel"><div style="height:3000px;width:3000px">Oversized panel content</div></div>'
        : `export default function Fixed(){return <main style={{height:3000,width:3000,overflow:'auto'}}><h1>Fixed screen</h1><div id="panel" style={{width:200,height:100,overflow:'scroll'}}><div style={{height:3000,width:3000}}>Oversized panel content</div></div></main>}`;
    await mutate(request, token, "create_component", {
      title: "Fixed screen",
      format,
      source,
    });
    const result = await mutate(request, token, "execute_script", {
      componentID: (await canvas(request, token)).focusedID,
      script: `
      const panel=document.getElementById('panel');
      window.scrollTo(300,300); panel.scrollTo(300,300);
      return {pageX:window.scrollX,pageY:window.scrollY,panelX:panel.scrollLeft,panelY:panel.scrollTop,
        overflow:getComputedStyle(panel).overflow,bodyHeight:document.body.getBoundingClientRect().height,height:window.innerHeight};
    `,
    });
    expect(result.value).toMatchObject({
      pageX: 0,
      pageY: 0,
      panelX: 0,
      panelY: 0,
      overflow: "clip",
    });
    expect(result.value.bodyHeight).toBe(result.value.height);
  }
  await call(request, token, "disconnect_canvas");
});
test("image to instructions to HTTP claim, HTML state, data, script, failed edit, durable reload", async ({
  page,
  request,
}) => {
  await pairing(page);
  // Decode in memory. A screenshot of the pairing screen is a credential.
  const screenshot = await page.screenshot();
  const png = PNG.sync.read(screenshot);
  const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
  expect(decoded).toBeTruthy();
  const url = new URL(decoded!.data);
  expect(url.pathname).toBe("/agent");
  const doc = await request.get(url.origin + url.pathname);
  expect(doc.headers()["content-type"]).toContain("text/plain");
  const guide = await doc.text();
  const code = url.hash.slice(1);
  expect(guide.includes(code)).toBe(false);
  expect(guide).toContain("Welcome to Canvas");
  expect(guide).toContain("execute_script");
  expect(guide).toContain(url.origin + "/SKILL.md");
  const probe = await request.post("/control/pairing_status", { data: { code } });
  expect((await probe.json()).result.status).toBe("valid");
  const claimKey = randomBytes(32).toString("base64url");
  const response = await request.post("/control/claim_canvas", {
    data: { code, claimKey },
  });
  const token = (await response.json()).result.controlToken;
  expect(token).toBeTruthy();
  await expect(page.locator(".qr")).toHaveCount(0);
  const created = await mutate(request, token, "create_component", {
    title: "Counter",
    format: "html",
    source: html,
  });
  const id = created.focusedID;
  const content = page.frameLocator("iframe");
  await expect(
    content.getByRole("heading", { name: "My counter" }),
  ).toBeVisible();
  await content.getByRole("button", { name: "Count 0", exact: true }).click();
  await expect(
    content.getByRole("button", { name: "Count 1", exact: true }),
  ).toBeVisible();
  await mutate(request, token, "set_component_data", {
    componentID: id,
    data: { message: "Live observation" },
  });
  await expect(content.locator("output")).toHaveText("Live observation");
  const script = await mutate(request, token, "execute_script", {
    componentID: id,
    script:
      'await nova.setState({count:7}); document.querySelector("h1").style.color="cyan"; return {count:nova.getState().count};',
  });
  expect(script.value).toEqual({ count: 7 });
  await expect(
    content.getByRole("button", { name: "Count 7", exact: true }),
  ).toBeVisible();
  const c = await canvas(request, token);
  const failed = await call(request, token, "update_component", {
    operationID: crypto.randomUUID(),
    expectedRevision: c.revision,
    componentID: id,
    title: "Broken",
    format: "html",
    source: '<h1>Broken</h1><script>throw Error("broken update")</script>',
  });
  expect(failed).toMatchObject({ ok: false, error: { code: "render_error" } });
  await expect(
    page.frameLocator("iframe").getByRole("heading", { name: "My counter" }),
  ).toBeVisible();
  expect(
    (await call(request, token, "read_component", { componentID: id })).result
      .source,
  ).toBe(html);
  await page.reload();
  await expect(page.locator(".status")).toHaveText("connected");
  await expect(page.locator(".qr")).toHaveCount(0);
  const next = token;
  await expect(
    page
      .frameLocator("iframe")
      .getByRole("button", { name: "Count 7", exact: true }),
  ).toBeVisible();
  expect((await canvas(request, next)).components).toHaveLength(1);
});
test("React renderer, in-place update, right insertion, MCP navigation and HTML CRUD", async ({
  page,
  request,
}) => {
  const token = await claim(page, request);
  const first = await mutate(request, token, "create_component", {
    title: "React",
    format: "react",
    source: react,
  });
  await expect(
    page.frameLocator("iframe").getByRole("heading", { name: "React counter" }),
  ).toBeVisible();
  await page
    .frameLocator("iframe")
    .getByRole("button", { name: "Count 0", exact: true })
    .click();
  await expect(
    page
      .frameLocator("iframe")
      .getByRole("button", { name: "Count 1", exact: true }),
  ).toBeVisible();
  const second = await mutate(request, token, "create_component", {
    title: "Second",
    format: "html",
    source: "<h1>Second</h1>",
  });
  const client = new Client({ name: "nova-e2e", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(origin + "/mcp"));
  await client.connect(transport);
  try {
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("execute_script");
    const c = await canvas(request, token);
    const response = await client.callTool({
      name: "navigate",
      arguments: {
        controlToken: token,
        operationID: crypto.randomUUID(),
        expectedRevision: c.revision,
        componentID: first.focusedID,
      },
    });
    expect(response.isError).not.toBe(true);
    await expect(
      page
        .frameLocator("iframe")
        .getByRole("button", { name: "Count 1", exact: true }),
    ).toBeVisible();
    const third = await mutate(request, token, "create_component", {
      title: "Middle",
      format: "html",
      source: "<h1>Middle</h1>",
    });
    expect(
      (await canvas(request, token)).components.map((c: any) => c.title),
    ).toEqual(["React", "Middle", "Second"]);
    await mutate(request, token, "update_component", {
      componentID: first.focusedID,
      title: "React edited",
      format: "react",
      source: react.replace("React counter", "Edited counter"),
    });
    expect(
      (await canvas(request, token)).components.map((c: any) => c.title),
    ).toEqual(["React edited", "Middle", "Second"]);
    await expect(
      page
        .frameLocator("iframe")
        .getByRole("heading", { name: "Edited counter" }),
    ).toBeVisible();
    await expect(
      page
        .frameLocator("iframe")
        .getByRole("button", { name: "Count 1", exact: true }),
    ).toBeVisible();
    await mutate(request, token, "delete_component", {
      componentID: third.focusedID,
    });
    await mutate(request, token, "delete_component", {
      componentID: second.focusedID,
    });
    expect((await canvas(request, token)).components).toHaveLength(1);
    const denied = await client.callTool({
      name: "get_canvas",
      arguments: { controlToken: "wrong-credential-long-enough" },
    });
    expect(denied.isError).toBe(true);
  } finally {
    await client.close();
  }
});
test("simultaneous claims, tab isolation, credentials, duplicate and stale operations, script errors and timeout", async ({
  page,
  context,
  request,
}) => {
  const code = await pairing(page);
  const claims = await Promise.all([
    request.post("/control/claim_canvas", { data: { code } }),
    request.post("/control/claim_canvas", { data: { code } }),
  ]);
  expect(claims.filter((r) => r.ok())).toHaveLength(1);
  const token = (await claims.find((r) => r.ok())!.json()).result.controlToken;
  const other = await context.newPage();
  const otherToken = await claim(other, request);
  expect((await canvas(request, otherToken)).components).toHaveLength(0);
  const args = {
    operationID: crypto.randomUUID(),
    expectedRevision: 0,
    title: "Private frame",
    format: "html",
    source: html,
  };
  const first = await call(request, token, "create_component", args);
  const repeat = await call(request, token, "create_component", args);
  expect(repeat).toEqual(first);
  expect((await canvas(request, token)).components).toHaveLength(1);
  expect(
    await call(request, token, "create_component", {
      ...args,
      operationID: crypto.randomUUID(),
    }),
  ).toMatchObject({ ok: false, error: { code: "conflict" } });
  const componentID = first.result.focusedID;
  const isolated = await mutate(request, token, "execute_script", {
    componentID,
    script:
      'let storage=false,parentRead=false;try{localStorage.getItem("nova.owner");storage=true}catch{}try{parent.document.body;parentRead=true}catch{}return {storage,parentRead,token:typeof window.controlToken};',
  });
  expect(isolated.value).toEqual({
    storage: false,
    parentRead: false,
    token: "undefined",
  });
  let c = await canvas(request, token);
  const thrown = await call(request, token, "execute_script", {
    operationID: crypto.randomUUID(),
    expectedRevision: c.revision,
    componentID,
    script: 'throw Error("script boom")',
  });
  expect(thrown).toMatchObject({ ok: false, error: { code: "script_error" } });
  c = await canvas(request, token);
  const timeoutArgs = {
    operationID: crypto.randomUUID(),
    expectedRevision: c.revision,
    componentID,
    script:
      "window.effects=(window.effects||0)+1;await new Promise(r=>setTimeout(r,7000));return window.effects;",
  };
  const timeout = await call(request, token, "execute_script", timeoutArgs);
  expect(timeout).toMatchObject({
    ok: false,
    error: { code: "script_timeout" },
  });
  expect(await call(request, token, "execute_script", timeoutArgs)).toEqual(
    timeout,
  );
  await revealCanvasControls(page);
  await page
    .getByRole("button", { name: "Canvas controls", exact: true })
    .click();
  const revoked = page.waitForResponse(
    (response) =>
      response.url().endsWith("/control/owner") &&
      response.request().method() === "DELETE",
  );
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  expect((await revoked).ok()).toBe(true);
  expect(await call(request, token, "get_canvas")).toMatchObject({
    ok: false,
    error: { code: "unauthorized" },
  });
  expect((await canvas(request, otherToken)).components).toHaveLength(0);
  await other.close();
});
test("export/import, keyboard and swipe navigation, React failed compilation, MCP claim", async ({
  page,
  context,
  request,
}, testInfo) => {
  const expectReadyComponent = async (
    targetPage: Page,
    role: "heading" | "button",
    name: string,
  ) => {
    const content = targetPage
      .frameLocator("iframe")
      .getByRole(role, { name, exact: true });
    // A validation candidate can paint before the operation commits. Wait for
    // it first so an absent overlay cannot pass before import starts, then
    // resolve the content again after the committed iframe may have remounted.
    await expect(content).toBeVisible({ timeout: 15000 });
    await expect(targetPage.locator(".loading")).toHaveCount(0, {
      timeout: 15000,
    });
    await expect(content).toBeVisible({ timeout: 15000 });
    return content;
  };
  const token = await claim(page, request);
  const first = await mutate(request, token, "create_component", {
    title: "One",
    format: "react",
    source: react,
    state: { count: 4 },
  });
  await mutate(request, token, "create_component", {
    title: "Two",
    format: "html",
    source: "<h1>Second tool</h1>",
  });
  const second = await expectReadyComponent(page, "heading", "Second tool");
  await clickThroughIdle(page, second);
  await page.keyboard.press("ArrowLeft");
  await expectReadyComponent(page, "heading", "React counter");
  const c = await canvas(request, token);
  const failure = await call(request, token, "update_component", {
    operationID: crypto.randomUUID(),
    expectedRevision: c.revision,
    componentID: first.focusedID,
    title: "Broken",
    format: "react",
    source: "export default function X(){return <div>broken",
  });
  expect(failure.ok).toBe(false);
  await expectReadyComponent(page, "button", "Count 4");
  const target = page
    .frameLocator("iframe")
    .getByRole("heading", { name: "React counter", exact: true });
  // Hover waits for a stable, unobscured gesture target; visibility alone does
  // not guarantee that the loading overlay has stopped intercepting pointers.
  await hoverThroughIdle(page, target);
  const rect = await target.boundingBox();
  expect(rect, "Swipe target must have a bounding box").not.toBeNull();
  const startX = rect!.x + rect!.width * 0.8;
  const endX = rect!.x + rect!.width * 0.2;
  const y = rect!.y + rect!.height / 2;
  expect(
    startX - endX,
    "Swipe must exceed the 70px navigation threshold",
  ).toBeGreaterThan(70);
  await page.mouse.move(startX, y);
  await page.mouse.down();
  await page.mouse.move(endX, y, { steps: 12 });
  await page.mouse.up();
  await expectReadyComponent(page, "heading", "Second tool");
  await revealCanvasControls(page);
  await page
    .getByRole("button", { name: "Canvas controls", exact: true })
    .click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const exported = await download;
  const exportPath = testInfo.outputPath("canvas.json");
  await exported.saveAs(exportPath);
  const fresh = await context.newPage();
  const code = await pairing(fresh);
  const client = new Client({ name: "mcp-claim-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(origin + "/mcp")),
  );
  try {
    const claimed = await client.callTool({
      name: "claim_canvas",
      arguments: { code },
    });
    expect(claimed.isError).not.toBe(true);
  } finally {
    await client.close();
  }
  await expect(fresh.locator(".qr")).toHaveCount(0);
  await revealCanvasControls(fresh);
  await fresh
    .getByRole("button", { name: "Canvas controls", exact: true })
    .click();
  await fresh.locator("input[type=file]").setInputFiles(exportPath);
  const imported = await expectReadyComponent(fresh, "heading", "Second tool");
  // Focus the committed frame explicitly instead of sending a key to the
  // import control or an iframe that is still being replaced.
  await clickThroughIdle(fresh, imported);
  await fresh.keyboard.press("ArrowLeft");
  await expectReadyComponent(fresh, "button", "Count 4");
  await fresh.close();
});
test("interrupted browser execution is unknown and imports keep the old canvas on render failure", async ({
  page,
  request,
}) => {
  const token = await claim(page, request);
  const created = await mutate(request, token, "create_component", {
    title: "Keep me",
    format: "html",
    source: "<h1>Keep me</h1>",
  });
  const bad = {
    version: 2,
    revision: 0,
    focusedID: crypto.randomUUID(),
    components: [] as any[],
  };
  bad.components.push({
    id: bad.focusedID,
    title: "Broken import",
    version: 1,
    format: "html",
    source: '<h1>Bad</h1><script>throw Error("import failed")</script>',
    state: {},
    stateRevision: 0,
    data: {},
  });
  await page.locator("input[type=file]").setInputFiles({
    name: "bad.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(bad)),
  });
  await expect(
    page.getByRole("alert").filter({ hasText: /import failed|Script error/ }),
  ).toBeVisible();
  await expect(
    page.frameLocator("iframe").getByRole("heading", { name: "Keep me" }),
  ).toBeVisible();
  expect((await canvas(request, token)).focusedID).toBe(created.focusedID);
  const c = await canvas(request, token);
  const pending = call(request, token, "create_component", {
    operationID: crypto.randomUUID(),
    expectedRevision: c.revision,
    title: "Interrupted",
    format: "html",
    source:
      '<h1>Pending</h1><script type="module">await new Promise(r=>setTimeout(r,15000));</script>',
  });
  await expect(page.getByLabel("Updating canvas")).toBeVisible();
  await page.close();
  expect(await pending).toMatchObject({
    ok: false,
    error: { code: "unknown_outcome" },
  });
  const forbidden = await request.post("/control/owner", {
    headers: { Origin: "https://untrusted.example" },
  });
  expect(forbidden.status()).toBe(403);
});

test("agent working status stays through paint, finishes, clears on failure, and deduplicates", async ({
  page,
  request,
}) => {
  const token = await claim(page, request);
  const initial = await canvas(request, token);
  const args = {
    operationID: crypto.randomUUID(),
    expectedRevision: initial.revision,
    status: "working",
  };
  expect((await call(request, "invalid", "set_agent_status", args)).ok).toBe(
    false,
  );
  const start = await call(request, token, "set_agent_status", args);
  expect(start).toMatchObject({
    ok: true,
    result: { revision: initial.revision, receipt: "status" },
  });
  await expect(
    page.getByText("Your agent is building the UI now", { exact: true }),
  ).toBeVisible();
  await expect(page.locator(".loading .cube")).toBeVisible();
  expect((await canvas(request, token)).revision).toBe(initial.revision);
  await page.screenshot({ path: test.info().outputPath("agent-building.png") });
  const made = await mutate(request, token, "create_component", {
    title: "Ready",
    format: "html",
    source: "<h1>Ready</h1>",
  });
  await expect(page.locator(".loading")).toBeVisible();
  await mutate(request, token, "set_agent_status", { status: "finished" });
  await expect(page.locator(".loading")).toHaveCount(0);
  await expect(
    page.frameLocator("iframe").getByRole("heading", { name: "Ready" }),
  ).toBeVisible();
  expect(await call(request, token, "set_agent_status", args)).toEqual(start);
  await expect(page.locator(".loading")).toHaveCount(0);
  expect(
    await call(request, token, "set_agent_status", {
      ...args,
      operationID: crypto.randomUUID(),
    }),
  ).toMatchObject({ ok: false, error: { code: "conflict" } });
  await mutate(request, token, "set_agent_status", { status: "working" });
  const current = await canvas(request, token);
  const failed = await call(request, token, "update_component", {
    operationID: crypto.randomUUID(),
    expectedRevision: current.revision,
    componentID: made.focusedID,
    title: "Broken",
    format: "html",
    source: '<script>throw Error("broken candidate")</script>',
  });
  expect(failed.ok).toBe(false);
  await expect(page.locator(".loading")).toHaveCount(0);
  await expect(
    page.frameLocator("iframe").getByRole("heading", { name: "Ready" }),
  ).toBeVisible();
  await mutate(request, token, "set_agent_status", { status: "working" });
  await mutate(request, token, "update_component", {
    componentID: made.focusedID,
    title: "Updated",
    format: "html",
    source: "<h1>Updated</h1>",
  });
  await expect(page.locator(".loading")).toBeVisible();
  await mutate(request, token, "set_agent_status", { status: "finished" });
  await expect(page.locator(".loading")).toHaveCount(0);
  await expect(
    page.frameLocator("iframe").getByRole("heading", { name: "Updated" }),
  ).toBeVisible();
  const client = new Client({ name: "status-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(origin + "/mcp")),
  );
  try {
    for (const status of ["working", "finished"]) {
      const state = await canvas(request, token);
      const result = await client.callTool({
        name: "set_agent_status",
        arguments: {
          controlToken: token,
          operationID: crypto.randomUUID(),
          expectedRevision: state.revision,
          status,
        },
      });
      expect(result.isError).not.toBe(true);
      expect(JSON.parse((result.content as any)[0].text)).toMatchObject({
        ok: true,
        result: { receipt: "status" },
      });
      await expect(page.locator(".loading")).toHaveCount(
        status === "working" ? 1 : 0,
      );
    }
  } finally {
    await client.close();
  }
});

test("abandoned agent status expires and clears on disconnect and reload", async ({
  page,
  request,
}) => {
  const token = await claim(page, request);
  await page.clock.install();
  await mutate(request, token, "set_agent_status", { status: "working" });
  await expect(page.locator(".loading")).toBeVisible();
  await page.clock.fastForward(120001);
  await expect(page.locator(".loading")).toHaveCount(0);
  expect((await canvas(request, token)).agentStatus.status).toBe("idle");
  await mutate(request, token, "set_agent_status", { status: "working" });
  await revealCanvasControls(page);
  await page.getByRole("button", { name: "Canvas controls" }).click();
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(page.locator(".loading")).toHaveCount(0);
  const next = await claim(page, request);
  await mutate(request, next, "set_agent_status", { status: "working" });
  await page.reload();
  await expect(page.locator(".status")).toHaveText("connected");
  await expect(page.locator(".qr")).toHaveCount(0);
  await expect(page.locator(".loading")).toHaveCount(0);
  expect((await call(request, next, "get_canvas")).ok).toBe(true);
});

test("lost claim recovery, transport resume, explicit agent disconnect and separate tabs", async ({
  page,
  request,
  context,
}) => {
  const sockets: any[] = [];
  await page.routeWebSocket(/\/control\/socket$/, (socket) => {
    socket.connectToServer();
    sockets.push(socket);
  });
  const code = await pairing(page);
  const claimKey = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString("base64url");
  const args = { code, claimKey };
  // The first response is deliberately discarded, as if the agent lost it.
  await request.post("/control/claim_canvas", { data: args });
  await expect(page.locator(".status")).toHaveText("connected");
  const recovered = await (
    await request.post("/control/claim_canvas", { data: args })
  ).json();
  expect(recovered).toMatchObject({
    ok: true,
    result: { recovered: true, expiresAt: null },
  });
  const token = recovered.result.controlToken;
  const other = await context.newPage();
  const otherToken = await claim(other, request);
  await mutate(request, token, "create_component", {
    title: "Durable",
    format: "html",
    source: "<h1>Still here</h1>",
  });
  await sockets[0].close({ code: 1011 });
  await expect.poll(() => sockets.length).toBe(2);
  await expect(page.locator(".status")).toHaveText("connected");
  await expect(page.locator(".qr")).toHaveCount(0);
  await expect(
    page.frameLocator("iframe").getByRole("heading", { name: "Still here" }),
  ).toBeVisible();
  expect((await canvas(request, token)).components).toHaveLength(1);
  expect((await canvas(request, otherToken)).components).toHaveLength(0);
  await page.reload();
  await expect(page.locator(".status")).toHaveText("connected");
  await expect(
    page.frameLocator("iframe").getByRole("heading", { name: "Still here" }),
  ).toBeVisible();
  const client = new Client({ name: "disconnect-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(origin + "/mcp")),
  );
  try {
    const result = await client.callTool({
      name: "disconnect_canvas",
      arguments: { controlToken: token },
    });
    expect(JSON.parse((result.content as any)[0].text)).toMatchObject({
      ok: true,
      result: { receipt: "revoked" },
    });
  } finally {
    await client.close();
  }
  await expect(page.locator(".status")).toHaveText("disconnected");
  expect((await call(request, token, "get_canvas")).error.code).toBe(
    "unauthorized",
  );
  expect(
    (await (await request.post("/control/claim_canvas", { data: args })).json())
      .ok,
  ).toBe(false);
  expect((await canvas(request, otherToken)).components).toHaveLength(0);
  await other.close();
});

test("a duplicated tab cannot inherit the original tab's durable pairing", async ({
  page,
  request,
}) => {
  const token = await claim(page, request);
  const popupPromise = page.waitForEvent("popup");
  await page.evaluate(() => window.open(location.href, "_blank"));
  const duplicate = await popupPromise;
  await expect(duplicate.locator(".qr")).toBeVisible();
  const code = new URL(
    (await duplicate.locator(".pair-link").getAttribute("href"))!,
  ).hash.slice(1);
  const other = await (
    await request.post("/control/claim_canvas", { data: { code } })
  ).json();
  expect(other.ok).toBe(true);
  expect(other.result.controlToken).not.toBe(token);
  expect((await canvas(request, token)).components).toHaveLength(0);
  await expect(page.locator(".status")).toHaveText("connected");
  await duplicate.close();
});

test("an offline owner disconnect is retried before the browser can resume", async ({
  page,
  request,
  context,
}) => {
  const token = await claim(page, request);
  await context.setOffline(true);
  await revealCanvasControls(page);
  await page.getByRole("button", { name: "Canvas controls" }).click();
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(page.locator(".status")).toHaveText("disconnected");
  await expect
    .poll(() =>
      page.evaluate(() => !!sessionStorage.getItem("nova.disconnectPending")),
    )
    .toBe(true);
  await context.setOffline(false);
  await page.reload();
  await expect(page.locator(".qr")).toBeVisible();
  expect((await call(request, token, "get_canvas")).error.code).toBe(
    "unauthorized",
  );
  expect(
    await page.evaluate(() => sessionStorage.getItem("nova.disconnectPending")),
  ).toBeNull();
});

test("HTTP code probes and rejected MCP probes do not consume a code; Reconnect preserves a claim", async ({
  page,
  request,
}) => {
  const code = await pairing(page);
  const probe = await call(request, "", "pairing_status", { code });
  expect(probe).toMatchObject({ ok: true, result: { status: "valid" } });
  const client = new Client({ name: "pairing-probe-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(origin + "/mcp")),
  );
  try {
    const mcp = await client.callTool({
      name: "pairing_status",
      arguments: { code },
    });
    expect(mcp.isError).toBe(true);
    expect(JSON.stringify(mcp)).toContain("controlToken");
    const fake = await client.callTool({
      name: "pairing_status",
      arguments: { code, controlToken: "not-a-real-paired-token-long-enough" },
    });
    expect(fake.isError).toBe(true);
    expect(JSON.parse((fake.content as any)[0].text)).toMatchObject({
      ok: false,
      error: { code: "unauthorized" },
    });
  } finally {
    await client.close();
  }
  const claimed = await (
    await request.post("/control/claim_canvas", { data: { code } })
  ).json();
  expect(claimed.ok).toBe(true);
  await expect(page.locator(".qr")).toHaveCount(0);
  await revealCanvasControls(page);
  await page.getByRole("button", { name: "Canvas controls" }).click();
  await page.getByRole("button", { name: "Reconnect", exact: true }).click();
  await expect(page.locator(".status")).toHaveText("connected");
  await expect(page.locator(".qr")).toHaveCount(0);
  expect(
    (await canvas(request, claimed.result.controlToken)).components,
  ).toHaveLength(0);
  // To transfer control intentionally, disconnect FIRST, then reconnect.
  await revealCanvasControls(page);
  await page.getByRole("button", { name: "Canvas controls" }).click();
  const revoked = page.waitForResponse(
    (r) =>
      r.url().endsWith("/control/owner") && r.request().method() === "DELETE",
  );
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  expect((await revoked).ok()).toBe(true);
  await revealCanvasControls(page);
  await page.getByRole("button", { name: "Canvas controls" }).click();
  await page.getByRole("button", { name: "Reconnect", exact: true }).click();
  await expect(page.locator(".qr")).toBeVisible();
  expect(
    new URL(
      (await page.locator(".pair-link").getAttribute("href"))!,
    ).hash.slice(1),
  ).not.toBe(code);
  expect(
    (await call(request, claimed.result.controlToken, "get_canvas")).error.code,
  ).toBe("unauthorized");
});

for (const format of ["react", "html"] as const) {
  test(`agent reads ${format} client diagnostics`, async ({
    page,
    request,
  }) => {
    const token = await claim(page, request);
    await mutate(request, token, "create_component", {
      title: "Diagnostics",
      format,
      source:
        format === "html"
          ? '<h1>Diagnostics</h1><script>console.warn("startup warning")</script>'
          : 'import React from "react";export default function App(){React.useEffect(()=>console.warn("startup warning"),[]);return <h1>Diagnostics</h1>}',
    });
    await expect
      .poll(async () =>
        JSON.stringify(await call(request, token, "get_console")),
      )
      .toContain("startup warning");
    const c = await canvas(request, token);
    await mutate(request, token, "execute_script", {
      componentID: c.focusedID,
      script:
        'console.error("action error"); Promise.reject(new Error("async rejection")); return true;',
    });
    await expect
      .poll(async () =>
        JSON.stringify(await call(request, token, "get_console")),
      )
      .toContain("async rejection");
    const client = new Client({ name: "diagnostics-test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(origin + "/mcp")),
    );
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toContain(
        "get_console",
      );
      const result = await client.callTool({
        name: "get_console",
        arguments: { controlToken: token },
      });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result)).toContain("action error");
      const denied = await client.callTool({
        name: "get_console",
        arguments: { controlToken: "wrong-credential-long-enough" },
      });
      expect(denied.isError).toBe(true);
    } finally {
      await client.close();
    }
    const logs = await call(request, token, "get_console", {
      componentID: c.focusedID,
    });
    expect(logs.ok).toBe(true);
    expect(
      logs.result.entries.every((e: any) => e.componentID === c.focusedID),
    ).toBe(true);
    expect(
      (await call(request, token, "get_console", { after: logs.result.cursor }))
        .result.entries,
    ).toEqual([]);
  });
}
