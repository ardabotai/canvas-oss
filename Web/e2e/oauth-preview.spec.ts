import { createServer } from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { test, expect } from "@playwright/test";
import { randomBytes, createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const origin = process.env.NOVA_TEST_ORIGIN || "http://127.0.0.1:3100";
test.use({ ignoreHTTPSErrors: true }); // isolated local callback fixture only
let callbackServer: ReturnType<typeof createServer>,
  callbackURL: string,
  tlsDirectory: string;
test.beforeAll(async () => {
  tlsDirectory = mkdtempSync(tmpdir() + "/nova-oauth-tls-");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      tlsDirectory + "/key.pem",
      "-out",
      tlsDirectory + "/cert.pem",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
    ],
    { stdio: "ignore" },
  );
  callbackServer = createServer(
    {
      key: readFileSync(tlsDirectory + "/key.pem"),
      cert: readFileSync(tlsDirectory + "/cert.pem"),
    },
    (req, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end("<h1>Connected</h1>");
    },
  );
  callbackServer.listen(0, "127.0.0.1");
  await once(callbackServer, "listening");
  callbackURL = `https://127.0.0.1:${(callbackServer.address() as any).port}/callback`;
});
test.afterAll(async () => {
  callbackServer?.closeAllConnections();
  if (callbackServer)
    await new Promise<void>((resolve) => callbackServer.close(() => resolve()));
  if (tlsDirectory) rmSync(tlsDirectory, { recursive: true, force: true });
});
test("OAuth consent to MCP draft screenshot, publish, interact and disconnect", async ({
  page,
  request,
}, info) => {
  test.skip(
    !process.env.NOVA_PREVIEW_WORKER_URL || !process.env.NOVA_OAUTH_ENABLED,
    "Requires isolated preview worker and OAuth",
  );
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const pairing = new URL(
    (await page.locator(".pair-link").getAttribute("href"))!,
  ).hash.slice(1);
  const registered = await (
    await request.post("/register", {
      data: {
        client_name: "Canvas integration test",
        redirect_uris: [callbackURL],
        token_endpoint_auth_method: "none",
      },
    })
  ).json();
  const verifier = randomBytes(32).toString("base64url");
  const params = new URLSearchParams({
    response_type: "code",
    client_id: registered.client_id,
    redirect_uri: registered.redirect_uris[0],
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    scope: "canvas:control",
    resource: origin + "/mcp/oauth",
  });
  const consent = await page.context().newPage();
  await consent.goto(origin + "/authorize?" + params);
  await consent
    .getByRole("textbox", { name: "Screen pairing code" })
    .fill(pairing);
  await consent.getByRole("button", { name: "Connect this screen" }).click();
  await expect(
    consent.getByRole("heading", { name: "Connected", exact: true }),
  ).toBeVisible();
  const code = new URL(consent.url()).searchParams.get("code")!;
  await consent.close();
  await page.bringToFront();
  const token = await (
    await request.post("/token", {
      form: {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: registered.client_id,
        redirect_uri: registered.redirect_uris[0],
        resource: origin + "/mcp/oauth",
      },
    })
  ).json();
  const client = new Client({ name: "nova-integration", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(origin + "/mcp/oauth"), {
      requestInit: {
        headers: { Authorization: "Bearer " + token.access_token },
      },
    }),
  );
  const call = async (name: string, args: any = {}) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    return JSON.parse(
      (result.content as any[]).find((c) => c.type === "text").text,
    );
  };
  try {
    const canvas = await call("get_canvas");
    expect(canvas.ok).toBe(true);
    const draft = await call("prepare_draft", {
      operationID: crypto.randomUUID(),
      expectedRevision: canvas.result.revision,
      action: "create",
      title: "Welcome",
      format: "html",
      source:
        '<h1>Welcome to Canvas</h1><button id="count" onclick="this.textContent=\'Count 1\'">Count 0</button>',
    });
    const shot = await client.callTool({
      name: "screenshot_draft",
      arguments: {
        draftID: draft.result.draftID,
        expectedVersion: draft.result.version,
      },
    });
    expect(shot.isError, JSON.stringify(shot)).not.toBe(true);
    const image = (shot.content as any[]).find((c) => c.type === "image");
    expect(image.mimeType).toBe("image/png");
    await info.attach("mcp-draft-screenshot", {
      body: Buffer.from(image.data, "base64"),
      contentType: "image/png",
    });
    expect((await call("get_canvas")).result.components).toHaveLength(0);
    const published = await call("publish_draft", {
      operationID: crypto.randomUUID(),
      expectedRevision: canvas.result.revision,
      draftID: draft.result.draftID,
      version: draft.result.version,
      review: "visual",
    });
    expect(published.ok).toBe(true);
    await expect(
      page.frameLocator("iframe.component-frame").getByText("Welcome to Canvas"),
    ).toBeVisible();
    const focused = await call("get_canvas");
    await call("execute_script", {
      operationID: crypto.randomUUID(),
      expectedRevision: focused.result.revision,
      componentID: focused.result.focusedID,
      script:
        'document.querySelector("#count").click(); return document.querySelector("#count").textContent;',
    });
    await expect(
      page
        .frameLocator("iframe.component-frame")
        .getByRole("button", { name: "Count 1" }),
    ).toBeVisible();
    await call("disconnect_canvas");
    const rejected = await client.callTool({
      name: "get_canvas",
      arguments: {},
    });
    expect(rejected.isError).toBe(true);
  } finally {
    await client.close();
  }
});
