import {
  test,
  expect,
  type Page,
  type APIRequestContext,
} from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const origin = process.env.NOVA_TEST_ORIGIN || "http://127.0.0.1:3100";
const html =
  '<h1>Private counter</h1><button id="counter">Count 0</button><script>function draw(){document.querySelector("#counter").textContent="Count "+(nova.getState().count||0)}draw();document.querySelector("#counter").onclick=async()=>{await nova.setState({count:(nova.getState().count||0)+1});draw()};window.addEventListener("nova:state",draw)</script>';
async function connect(page: Page, request: APIRequestContext) {
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const code = new URL(
    (await page.locator(".pair-link").getAttribute("href"))!,
  ).hash.slice(1);
  const claim = await (
    await request.post("/control/claim_canvas", { data: { code } })
  ).json();
  expect(claim.ok).toBe(true);
  const token = claim.result.controlToken;
  const call = async (name: string, args: any = {}) =>
    (
      await request.post("/control/" + name, {
        headers: { Authorization: "Bearer " + token },
        data: args,
      })
    ).json();
  const mutate = async (name: string, args: any = {}) => {
    await page.bringToFront();
    const state = await call("get_canvas");
    expect(state.ok, JSON.stringify(state)).toBe(true);
    return call(name, {
      operationID: crypto.randomUUID(),
      expectedRevision: state.result.revision,
      ...args,
    });
  };
  const prepare = async (args: any = {}) => {
    const response = await mutate("prepare_draft", {
      action: "create",
      title: "Private",
      format: "html",
      source: html,
      ...args,
    });
    expect(response.ok, JSON.stringify(response)).toBe(true);
    return response.result;
  };
  const previewRead = (link: string) =>
    request.post("/control/draft-preview", {
      headers: { Authorization: "Bearer " + new URL(link).hash.slice(1) },
    });
  return { token, call, mutate, prepare, previewRead };
}

test("HTTP draft → real private preview → MCP edit and explicit publish, with isolated state", async ({
  page,
  request,
  browser,
}, testInfo) => {
  const { token, call, mutate, prepare, previewRead } = await connect(
    page,
    request,
  );
  const draft = await prepare();
  expect(draft.revision).toBe(0);
  expect(draft.receipt).toBe("draft");
  expect(draft.previewURL).toContain("/preview#");
  expect(JSON.stringify(draft)).not.toContain(token);
  expect((await call("get_canvas")).result.components).toHaveLength(0);
  expect((await mutate("set_agent_status", { status: "working" })).ok).toBe(
    true,
  );
  expect((await mutate("set_agent_status", { status: "finished" })).ok).toBe(
    true,
  );
  await expect(
    page.getByText("Your agent is reviewing the UI", { exact: true }),
  ).toBeVisible();
  await expect(page.locator(".loading")).not.toHaveClass(/fading/);
  await expect(page.locator("iframe")).toHaveCount(0);
  const previewCapability = new URL(draft.previewURL).hash.slice(1);
  const forbiddenControl = await request.post("/control/get_canvas", {
    headers: { Authorization: "Bearer " + previewCapability },
    data: {},
  });
  expect((await forbiddenControl.json()).ok).toBe(false);
  // An independent agent browser does not hide the user's screen.
  const agent = await browser.newContext({
    viewport: {
      width: draft.display.container.width,
      height: draft.display.container.height + 72,
    },
    deviceScaleFactor: draft.display.devicePixelRatio,
  });
  const preview = await agent.newPage();
  try {
    await preview.goto(draft.previewURL);
    await expect(
      preview.getByText("Ready for review · not published", { exact: true }),
    ).toBeVisible();
    expect(new URL(preview.url()).hash).toBe("");
    const frame = preview.frameLocator("iframe");
    await frame.getByRole("button", { name: "Count 0", exact: true }).click();
    await expect(
      frame.getByRole("button", { name: "Count 1", exact: true }),
    ).toBeVisible();
    const read = await call("read_draft", { draftID: draft.draftID });
    expect(read.result.component.state).toEqual({});
    expect((await call("get_canvas")).result.components).toHaveLength(0);
    const isolation = await frame.locator("body").evaluate(() => {
      let parentDenied = false,
        storageDenied = false;
      try {
        void parent.document.body;
      } catch {
        parentDenied = true;
      }
      try {
        void localStorage.length;
      } catch {
        storageDenied = true;
      }
      return { parentDenied, storageDenied, url: location.href };
    });
    expect(isolation.parentDenied).toBe(true);
    expect(isolation.storageDenied).toBe(true);
    expect(isolation.url).not.toContain(
      new URL(draft.previewURL).hash.slice(1),
    );
    await page.bringToFront();
    const bypass = await mutate("create_component", {
      title: "Bypass",
      format: "html",
      source: "bypass",
    });
    expect(bypass.error.code).toBe("draft_pending");

    const mcp = new Client({ name: "draft-review-test", version: "1" });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(origin + "/mcp")),
    );
    try {
      const tools = await mcp.listTools();
      for (const name of [
        "prepare_draft",
        "read_draft",
        "screenshot_draft",
        "update_draft",
        "publish_draft",
        "discard_draft",
      ])
        expect(tools.tools.some((t) => t.name === name)).toBe(true);
      const args = {
        controlToken: token,
        operationID: crypto.randomUUID(),
        expectedRevision: 0,
        draftID: draft.draftID,
        expectedVersion: 1,
        title: "Reviewed",
        format: "react",
        source:
          "export default function Tool({state,actions}){return <main style={{height:'100%',display:'grid',placeContent:'center',background:'#162f36',color:'white',fontFamily:'system-ui'}}><h1>Welcome to Canvas</h1><button onClick={()=>actions.setState({count:(state.count||0)+1})}>Count {state.count||0}</button></main>}",
      };
      const editResponse = await mcp.callTool({
        name: "update_draft",
        arguments: args,
      });
      const edited = JSON.parse((editResponse.content as any)[0].text);
      expect(edited.ok, JSON.stringify(edited)).toBe(true);
      expect(edited.result.version).toBe(2);
      expect(edited.result.expiresAt).toBe(draft.expiresAt);
      expect((await previewRead(draft.previewURL)).ok()).toBe(false);
      expect(
        (
          await mutate("publish_draft", {
            draftID: draft.draftID,
            version: 1,
            review: "visual",
          })
        ).error.code,
      ).toBe("conflict");
      await preview.goto(edited.result.previewURL);
      await expect(
        preview
          .frameLocator("iframe")
          .getByRole("heading", { name: "Welcome to Canvas" }),
      ).toBeVisible();
      await expect(
        preview.getByText("Ready for review · not published", { exact: true }),
      ).toBeVisible();
      await preview.screenshot({
        path: testInfo.outputPath("private-reviewed.png"),
      });
      await page.bringToFront();
      const publishArgs = {
        controlToken: token,
        operationID: crypto.randomUUID(),
        expectedRevision: 0,
        draftID: draft.draftID,
        version: 2,
        review: "visual",
      };
      const published = JSON.parse(
        (
          (
            await mcp.callTool({
              name: "publish_draft",
              arguments: publishArgs,
            })
          ).content as any
        )[0].text,
      );
      expect(published.ok, JSON.stringify(published)).toBe(true);
      expect(published.result).toMatchObject({ revision: 1, receipt: "paint" });
      await expect(page.locator(".loading")).toHaveCount(0);
      await expect(
        page
          .frameLocator("iframe")
          .getByRole("heading", { name: "Welcome to Canvas" }),
      ).toBeVisible();
      const repeated = JSON.parse(
        (
          (
            await mcp.callTool({
              name: "publish_draft",
              arguments: publishArgs,
            })
          ).content as any
        )[0].text,
      );
      expect(repeated).toEqual(published);
      const live = (await call("get_canvas")).result;
      expect(live.components).toHaveLength(1);
      expect(live.draft).toBeNull();
      expect(live.revision).toBe(1);
      expect((await previewRead(edited.result.previewURL)).ok()).toBe(false);
      await expect(
        page
          .frameLocator("iframe")
          .getByRole("button", { name: "Count 0", exact: true }),
      ).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("published.png") });
    } finally {
      await mcp.close();
    }
  } finally {
    await agent.close();
    await call("disconnect_canvas");
  }
});

test("edits retain published source through failed review/publication and detect changed targets", async ({
  page,
  request,
}) => {
  const { call, mutate, prepare, previewRead } = await connect(page, request);
  const live = await mutate("create_component", {
    title: "Original",
    format: "html",
    source: "<h1>Original screen</h1>",
    state: { count: 7 },
  });
  const id = live.result.focusedID;
  const draft = await prepare({
    action: "update",
    componentID: id,
    title: "Broken",
    format: "react",
    source:
      "export default function Tool(){throw Error('draft deliberate failure')}",
  });
  await expect(
    page
      .frameLocator("iframe")
      .getByRole("heading", { name: "Original screen" }),
  ).toBeVisible();
  const failed = await mutate("publish_draft", {
    draftID: draft.draftID,
    version: 1,
    review: "structural",
  });
  expect(failed.ok).toBe(false);
  expect(
    (await call("read_component", { componentID: id })).result.source,
  ).toContain("Original screen");
  expect((await call("get_canvas")).result.draft.version).toBe(1);
  const updated = await mutate("update_draft", {
    draftID: draft.draftID,
    expectedVersion: 1,
    title: "Fixed",
    format: "html",
    source: "<h1>Fixed screen</h1>",
  });
  expect(updated.ok).toBe(true);
  await page.setViewportSize({ width: 900, height: 600 });
  expect(
    (
      await mutate("publish_draft", {
        draftID: draft.draftID,
        version: 2,
        review: "visual",
      })
    ).error.code,
  ).toBe("conflict");
  const originalDPR = await page.evaluate(() => devicePixelRatio);
  // Exercise the publication gate for a monitor/DPR change independently of size.
  const dprDraft = await mutate("update_draft", {
    draftID: draft.draftID,
    expectedVersion: 2,
    title: "Fixed",
    format: "html",
    source: "<h1>Fixed screen</h1>",
  });
  expect(dprDraft.ok).toBe(true);
  await page.evaluate(
    (dpr) =>
      Object.defineProperty(window, "devicePixelRatio", {
        value: dpr + 1,
        configurable: true,
      }),
    originalDPR,
  );
  expect(
    (
      await mutate("publish_draft", {
        draftID: draft.draftID,
        version: 3,
        review: "structural",
      })
    ).error.code,
  ).toBe("conflict");
  await page.evaluate(
    (dpr) =>
      Object.defineProperty(window, "devicePixelRatio", {
        value: dpr,
        configurable: true,
      }),
    originalDPR,
  );
  // A real live data change invalidates the reviewed state even if expectedRevision is fresh.
  await mutate("set_component_data", {
    componentID: id,
    data: { message: "new" },
  });
  const staleRebase = await mutate("update_draft", {
    draftID: draft.draftID,
    expectedVersion: 3,
    title: "Fixed",
    format: "html",
    source: "<h1>Fixed screen</h1>",
  });
  expect(staleRebase.error.code).toBe("conflict");
  const fixed = await mutate("update_draft", {
    draftID: draft.draftID,
    expectedVersion: 3,
    title: "Fixed",
    format: "html",
    source: "<h1>Fixed screen</h1>",
    state: { count: 7 },
    data: { message: "new" },
  });
  expect(fixed.ok).toBe(true);
  const publish = await mutate("publish_draft", {
    draftID: draft.draftID,
    version: 4,
    review: "structural",
  });
  expect(publish.ok, JSON.stringify(publish)).toBe(true);
  const current = (await call("get_canvas")).result;
  expect(current.components).toHaveLength(1);
  expect(current.focusedID).toBe(id);
  expect(
    (await call("read_component", { componentID: id })).result,
  ).toMatchObject({ state: { count: 7 }, data: { message: "new" } });
  expect((await previewRead(fixed.result.previewURL)).ok()).toBe(false);
  await expect(
    page.frameLocator("iframe").getByRole("heading", { name: "Fixed screen" }),
  ).toBeVisible();
  await call("disconnect_canvas");
});

test("drafts expire, discard, reload and revoke without changing the saved workspace", async ({
  page,
  request,
}) => {
  const { call, mutate, prepare, previewRead } = await connect(page, request);
  await page.clock.install();
  const expired = await prepare();
  await page.clock.fastForward(900001);
  expect(
    (await call("read_draft", { draftID: expired.draftID })).error.code,
  ).toBe("draft_unavailable");
  expect((await previewRead(expired.previewURL)).ok()).toBe(false);
  await expect(page.locator(".loading")).toHaveCount(0);
  const discard = await prepare();
  expect(
    (
      await mutate("discard_draft", {
        draftID: discard.draftID,
        version: discard.version,
      })
    ).result.receipt,
  ).toBe("draft");
  expect((await previewRead(discard.previewURL)).ok()).toBe(false);
  const reloaded = await prepare();
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "agent connected.", exact: true }),
  ).toBeVisible();
  expect((await call("get_canvas")).result.draft).toBeNull();
  expect((await previewRead(reloaded.previewURL)).ok()).toBe(false);
  const revoked = await prepare();
  await call("disconnect_canvas");
  expect((await previewRead(revoked.previewURL)).ok()).toBe(false);
});

test("machine spec, skill and readable instructions teach explicit approval and private review", async ({
  request,
}) => {
  for (const path of ["/agent", "/SKILL.md"]) {
    const text = await (await request.get(path)).text();
    for (const name of [
      "prepare_draft",
      "read_draft",
      "screenshot_draft",
      "update_draft",
      "publish_draft",
      "discard_draft",
    ])
      expect(text).toContain(name);
    expect(text).toContain('review: "structural"');
    expect(text).toContain("never publishes a draft");
    expect(text).toContain("Preview quality loop");
    expect(text).toContain("Never put previewURL");
    expect(text).toContain("screenshot_draft");
  }
  const spec = await (await request.get("/agent.json")).json();
  expect(spec.preview.lifetimeSeconds).toBe(900);
  expect(spec.connectionPaths.streaming).toContain("host_start");
  expect(spec.connectionPaths.headed).toContain("claim_canvas");
  expect(spec.endpoints.publish_draft.schema.properties.review.enum).toEqual([
    "visual",
    "structural",
  ]);
  expect(spec.preview.endpointAuth).toContain("PREVIEW_FRAGMENT");
});
