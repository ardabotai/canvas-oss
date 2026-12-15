import {
  test,
  expect,
  type Page,
  type APIRequestContext,
} from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

async function pair(page: Page, request: APIRequestContext) {
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const link = (await page.locator(".pair-link").getAttribute("href"))!;
  const claim = await request.post("/control/claim_canvas", {
    data: { code: new URL(link).hash.slice(1) },
  });
  const token = (await claim.json()).result.controlToken;
  await expect(page.locator(".qr")).toHaveCount(0);
  const call = async (name: string, args: unknown = {}) =>
    (
      await request.post(`/control/${name}`, {
        headers: { Authorization: `Bearer ${token}` },
        data: args,
      })
    ).json();
  return { token, call };
}
async function visible(page: Page, value: boolean) {
  await page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (value ? "visible" : "hidden"),
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, value);
}
const source = {
  action: "create",
  title: "Queued art",
  format: "html",
  source: "<h1>Welcome to Canvas</h1>",
  expectedRevision: 0,
};

test("hidden canvas queues over HTTP, renders on return, and reports results through MCP", async ({
  page,
  request,
}) => {
  const { token, call } = await pair(page, request);
  await visible(page, false);
  await expect
    .poll(
      async () =>
        (
          await call("set_agent_status", {
            operationID: "hidden-status",
            expectedRevision: 0,
            status: "working",
          })
        ).error?.code,
    )
    .toBe("background");
  const args = { ...source, operationID: crypto.randomUUID() };
  const queued = await call("queue_component", args);
  expect(queued).toMatchObject({
    ok: true,
    result: { status: "queued", operationID: args.operationID },
  });
  expect(queued.result.expiresAt - Date.now()).toBeGreaterThan(3500000);
  expect(await call("queue_component", args)).toEqual(queued);
  await expect(page.locator("iframe")).toHaveCount(0);
  const canceled = { ...source, operationID: crypto.randomUUID() };
  await call("queue_component", canceled);
  expect(
    await call("cancel_operation", { operationID: canceled.operationID }),
  ).toMatchObject({ result: { status: "canceled" } });
  await visible(page, true);
  await expect(
    page
      .frameLocator("iframe")
      .getByRole("heading", { name: "Welcome to Canvas" }),
  ).toBeVisible();
  await expect
    .poll(
      async () =>
        (await call("get_operation", { operationID: args.operationID })).result
          .status,
    )
    .toBe("rendered");
  const rendered = await call("get_operation", {
    operationID: args.operationID,
  });
  expect(rendered.result.outcome.result).toMatchObject({
    revision: 1,
    receipt: "paint",
  });
  expect(await call("queue_component", args)).toEqual(rendered);
  const workspace = (await call("get_canvas")).result;
  expect(workspace.components).toHaveLength(1);
  const mcp = new Client({ name: "queue-e2e", version: "1" });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", page.url())),
  );
  try {
    const reply = await mcp.callTool({
      name: "get_operation",
      arguments: { controlToken: token, operationID: args.operationID },
    });
    expect(reply.isError).not.toBe(true);
    expect(JSON.stringify(reply.content)).toContain("rendered");
    const badID = crypto.randomUUID();
    await mcp.callTool({
      name: "queue_component",
      arguments: {
        controlToken: token,
        ...source,
        action: "update",
        componentID: workspace.focusedID,
        expectedRevision: 1,
        operationID: badID,
        source: '<h1>Broken</h1><script>throw Error("bad update")</script>',
      },
    });
    await expect
      .poll(
        async () =>
          (await call("get_operation", { operationID: badID })).result.status,
      )
      .toBe("failed");
    await expect(
      page
        .frameLocator("iframe")
        .getByRole("heading", { name: "Welcome to Canvas" }),
    ).toBeVisible();
    expect((await call("get_canvas")).result.revision).toBe(1);
    const staleID = crypto.randomUUID();
    await call("queue_component", { ...source, operationID: staleID });
    await expect
      .poll(
        async () =>
          (await call("get_operation", { operationID: staleID })).result.outcome
            ?.error?.code,
      )
      .toBe("conflict");
  } finally {
    await mcp.close();
  }
});

test("offline canvas accepts durable source and applies once after the same browser returns", async ({
  page,
  request,
}) => {
  const { call } = await pair(page, request);
  await page.goto("about:blank");
  await expect
    .poll(async () => (await call("get_canvas")).error?.code)
    .toBe("offline");
  const args = { ...source, operationID: crypto.randomUUID() };
  const queued = await call("queue_component", args);
  expect(queued).toMatchObject({ result: { status: "queued" } });
  expect(
    await call("get_operation", { operationID: args.operationID }),
  ).toEqual(queued);
  await page.goto("/");
  await expect(
    page
      .frameLocator("iframe")
      .getByRole("heading", { name: "Welcome to Canvas" }),
  ).toBeVisible();
  await expect
    .poll(
      async () =>
        (await call("get_operation", { operationID: args.operationID })).result
          .status,
    )
    .toBe("rendered");
  await page.reload();
  await expect(
    page
      .frameLocator("iframe")
      .getByRole("heading", { name: "Welcome to Canvas" }),
  ).toBeVisible();
  expect((await call("get_canvas")).result.components).toHaveLength(1);
});
