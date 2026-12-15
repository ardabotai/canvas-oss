import { afterEach, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { mountControl } from "../control/service.mjs";
import { canvasOAuth } from "../control/oauth.ts";
import type { CommandInvoker } from "../control/contracts.ts";
const servers: any[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(r));
  }
});
async function fixture(options: any = {}) {
  let auth: any;
  const server = createServer((req, res) => void auth.handle(req, res));
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as any).port}`;
  const invoke = vi.fn<CommandInvoker["invoke"]>(async () => ({
    ok: true,
    result: { controlToken: "private-screen-credential" },
  }));
  auth = options.mount
    ? mountControl(server, {
        origin,
        service: { invoke } as any,
        oauthEnabled: true,
      })
    : canvasOAuth({ origin, service: { invoke }, ...options });
  const register = async (redirect = "https://client.example/callback") => {
    const r = await fetch(origin + "/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Example",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      }),
    });
    return { status: r.status, ...(await r.json()) };
  };
  const client = await register();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const params = new URLSearchParams({
    client_id: client.client_id,
    response_type: "code",
    redirect_uri: client.redirect_uris[0],
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "canvas:control",
    state: "expected-state",
    resource: origin + "/mcp/oauth",
  });
  const consent = await fetch(origin + "/authorize?" + params);
  const html = await consent.text();
  const transaction =
    /name="transaction" value="([^"]+)"/.exec(html)?.[1] || "";
  const cookie = consent.headers.get("set-cookie")!.split(";")[0];
  const approve = (headers: any = {}) =>
    fetch(origin + "/oauth/approve", {
      method: "POST",
      redirect: "manual",
      headers: {
        origin,
        cookie,
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams({ transaction, pairingCode: "ABCD EFGH" }),
    });
  const exchange = (code: string, extra: any = {}) =>
    fetch(origin + "/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        redirect_uri: client.redirect_uris[0],
        resource: origin + "/mcp/oauth",
        ...extra,
      }),
    });
  return { auth, origin, invoke, register, client, approve, exchange, html };
}
it("uses HTTP SDK PKCE, one-time authorization and scoped opaque bearer tokens", async () => {
  const f = await fixture();
  expect(f.html).not.toContain("private-screen-credential");
  const approved = await f.approve();
  expect(approved.status).toBe(303);
  const redirect = new URL(approved.headers.get("location")!);
  expect(redirect.searchParams.get("state")).toBe("expected-state");
  const code = redirect.searchParams.get("code")!;
  expect(
    (await f.exchange(code, { code_verifier: "wrong".repeat(12) })).status,
  ).toBe(400);
  expect(
    (await f.exchange(code, { resource: "https://evil.example/mcp" })).status,
  ).toBe(400);
  const response = await f.exchange(code);
  expect(response.status).toBe(200);
  const token = await response.json();
  expect(JSON.stringify(token)).not.toContain("private-screen-credential");
  expect(
    (await f.auth.provider.verifyAccessToken(token.access_token)).extra
      .controlToken,
  ).toBe("private-screen-credential");
  expect((await f.exchange(code)).status).toBe(400);
  expect(f.invoke).toHaveBeenCalledWith(
    "claim_canvas",
    expect.objectContaining({ code: "ABCDEFGH", agentName: "Example" }),
  );
  await f.auth.provider.revokeToken(f.client, { token: token.access_token });
  await expect(
    f.auth.provider.verifyAccessToken(token.access_token),
  ).rejects.toThrow();
});
it("rejects cross-site consent, missing cookies, insecure redirects and transaction reuse", async () => {
  const f = await fixture();
  expect((await f.register("http://evil.example/callback")).status).toBe(400);
  expect((await f.approve({ origin: "https://evil.example" })).status).toBe(
    400,
  );
  expect((await f.approve({ cookie: "" })).status).toBe(400);
  expect(f.invoke).not.toHaveBeenCalled();
  expect((await f.approve()).status).toBe(303);
  expect((await f.approve()).status).toBe(400);
  expect(f.invoke).toHaveBeenCalledTimes(1);
});
it("rotates refresh tokens and revokes the family on reuse", async () => {
  const f = await fixture();
  const approval = await f.approve();
  const code = new URL(approval.headers.get("location")!).searchParams.get(
    "code",
  )!;
  const first = await (await f.exchange(code)).json();
  const second = await f.auth.provider.exchangeRefreshToken(
    f.client,
    first.refresh_token,
    ["canvas:control"],
    new URL(f.origin + "/mcp/oauth"),
  );
  await expect(
    f.auth.provider.verifyAccessToken(second.access_token),
  ).resolves.toBeTruthy();
  await expect(
    f.auth.provider.exchangeRefreshToken(f.client, first.refresh_token),
  ).rejects.toThrow("already used");
  await expect(
    f.auth.provider.verifyAccessToken(second.access_token),
  ).rejects.toThrow();
});

it("persists encrypted grants across restart and enforces access expiry", async () => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(tmpdir() + "/nova-oauth-");
  let time = Date.now();
  const options = {
    path: dir + "/state",
    secret: "a".repeat(32),
    now: () => time,
  };
  try {
    const f = await fixture(options);
    const approval = await f.approve();
    const code = new URL(approval.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const token = await (await f.exchange(code)).json();
    const saved = await readFile(options.path);
    expect(saved.toString()).not.toContain("private-screen-credential");
    expect(saved.toString()).not.toContain(token.access_token);
    const restarted = canvasOAuth({
      origin: f.origin,
      service: { invoke: f.invoke },
      ...options,
    });
    await expect(
      restarted.provider.verifyAccessToken(token.access_token),
    ).resolves.toBeTruthy();
    time += 3600001;
    await expect(
      restarted.provider.verifyAccessToken(token.access_token),
    ).rejects.toThrow();
    await expect(
      restarted.provider.exchangeRefreshToken(f.client, token.refresh_token),
    ).resolves.toBeTruthy();
    expect(() =>
      canvasOAuth({
        origin: f.origin,
        service: { invoke: f.invoke },
        ...options,
        secret: "b".repeat(32),
      }),
    ).toThrow("safely");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("requires OAuth bearer authentication and removes credentials from MCP tool arguments", async () => {
  const f = await fixture({ mount: true });
  const rpc = (token?: string) =>
    fetch(f.origin + "/mcp/oauth", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token ? { authorization: "Bearer " + token } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
  expect((await rpc()).status).toBe(401);
  const approval = await f.approve();
  const code = new URL(approval.headers.get("location")!).searchParams.get(
    "code",
  )!;
  const tokens = await (await f.exchange(code)).json();
  const response = await rpc(tokens.access_token);
  expect(response.status).toBe(200);
  const tools = (await response.json()).result.tools;
  expect(tools.some((t: any) => t.name === "get_canvas")).toBe(true);
  expect(tools.some((t: any) => t.name === "list_templates")).toBe(false);
  expect(tools.some((t: any) => t.name === "claim_canvas")).toBe(false);
  expect(JSON.stringify(tools)).not.toContain("controlToken");
  const call = await fetch(f.origin + "/mcp/oauth", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer " + tokens.access_token,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_canvas", arguments: {} },
    }),
  });
  expect(call.status).toBe(200);
  expect(f.invoke).toHaveBeenLastCalledWith(
    "get_canvas",
    {},
    "private-screen-credential",
  );
});

it("rejects foreign scopes, cross-client refresh and cross-client revocation", async () => {
  const f = await fixture();
  const approval = await f.approve();
  const code = new URL(approval.headers.get("location")!).searchParams.get(
    "code",
  )!;
  const tokens = await (await f.exchange(code)).json();
  const other = await f.register("https://other.example/callback");
  await expect(
    f.auth.provider.exchangeRefreshToken(f.client, tokens.refresh_token, [
      "admin",
    ]),
  ).rejects.toThrow("Unsupported scope");
  await expect(
    f.auth.provider.exchangeRefreshToken(other, tokens.refresh_token),
  ).rejects.toThrow("Invalid authorization");
  await f.auth.provider.revokeToken!(other, { token: tokens.access_token });
  await expect(
    f.auth.provider.verifyAccessToken(tokens.access_token),
  ).resolves.toBeTruthy();
});

it("caps pairing-code attempts per consent transaction", async () => {
  const f = await fixture();
  f.invoke.mockResolvedValue({
    ok: false,
    error: { code: "code_unknown", message: "Unknown." },
  });
  for (let attempt = 0; attempt < 6; attempt++)
    expect((await f.approve()).status).toBe(400);
  expect(f.invoke).toHaveBeenCalledTimes(5);
});
