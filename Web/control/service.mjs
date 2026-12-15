import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { commands } from "./commands.mjs";
import { toolMetadata } from "./tool-metadata.mjs";
import { ConnectionClient, ConnectionError } from "./connection-client.ts";
import {
  instructions,
  instructionsJson,
  browserQuickstart,
  hostedMcpInstructions,
} from "./instructions.mjs";
import { browserCheck, clientIP } from "./browser-check.ts";
import { previewGrants } from "./preview-grants.ts";
import { LocalConnectors } from "./local-connectors.ts";
import { screenshotDraft, renderDraft } from "./screenshot.mjs";
import { qualityStore, gateDecision, renderFailedLint } from "./quality-gate.ts";
import { canvasOAuth } from "./oauth.ts";
import { castTickets } from "./cast-tickets.ts";
export class ControlError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new ControlError(code, message);
};
const bearer = (req) =>
  /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(req.headers.authorization || "")?.[1];
const errorStatus = (code) => {
  if (code === "unauthorized") return 401;
  if (code === "forbidden") return 403;
  if (code === "code_already_claimed") return 409;
  if (code === "code_expired") return 410;
  if (code === "code_unknown") return 404;
  if (code === "rate_limit") return 429;
  if (["capacity", "unavailable"].includes(code)) return 503;
  if (
    [
      "invalid_request",
      "invalid_pairing",
      "code_malformed",
      "not_found",
    ].includes(code)
  )
    return 400;
  return 409;
};
function send(res, status, body, type = "application/json") {
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    ...(status === 429 ? { "retry-after": "60" } : {}),
  });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
}
async function body(req) {
  if (!req.headers["content-type"]?.startsWith("application/json"))
    fail("invalid_request", "Use application/json.");
  let size = 0,
    chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 350000) fail("invalid_request", "Request too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    fail("invalid_request", "Invalid JSON.");
  }
}
/**
 * Transitional JSDoc until this module is converted to TypeScript: types the
 * session-store seam so callers and test doubles depend on the contract.
 * @typedef {{
 *   origin: string,
 *   service?: import("./contracts.ts").CanvasBackend,
 *   [option: string]: unknown,
 * }} MountControlOptions
 * @param {import("node:http").Server} server
 * @param {MountControlOptions} options
 */
export function mountControl(
  server,
  {
    origin,
    socketOrigin = process.env.NOVA_SOCKET_ORIGIN || origin,
    service = new ConnectionClient(),
    verification = browserCheck({ origin }),
    castAppID = process.env.NOVA_CAST_APP_ID || "",
    tickets = castTickets(),
    connectors = new LocalConnectors({
      path: process.env.NOVA_CONNECTOR_STATE_PATH,
    }),
    previewWorkerURL = process.env.NOVA_PREVIEW_WORKER_URL,
    oauthEnabled = process.env.NOVA_OAUTH_ENABLED === "1",
    mcpAllowedOrigins = process.env.NOVA_MCP_ALLOWED_ORIGINS || "",
    previews = previewGrants({ origin }),
    quality = qualityStore(),
  },
) {
  // Exact origins only: no suffix matching, wildcards, or opaque/null origins.
  const mcpOrigins = new Set([
    origin,
    "https://chatgpt.com",
    "https://chat.openai.com",
    ...mcpAllowedOrigins
      .split(",")
      .map((value) => value.trim())
      .filter((value) => {
        try {
          const url = new URL(value);
          return (
            ["https:", "http:"].includes(url.protocol) && url.origin === value
          );
        } catch {
          return false;
        }
      }),
  ]);
  const oauth = oauthEnabled ? canvasOAuth({ origin, service }) : null;
  // Lint for an exact draft version: the screenshot's, or rendered on demand.
  async function lintFor(token, draftID, version) {
    const recorded = quality.get(token, draftID, version);
    if (recorded || !previewWorkerURL) return recorded;
    try {
      const rendered = await renderDraft(
        service,
        previewWorkerURL,
        draftID,
        version,
        token,
      );
      const lint = rendered.ok
        ? rendered.result.lint
        : rendered.error?.code === "preview_failed"
          ? renderFailedLint
          : undefined;
      quality.record(token, draftID, version, lint);
      return lint;
    } catch {
      return undefined; // Worker unreachable: publish proceeds, receipt says unchecked.
    }
  }
  async function publishDraft(args, token) {
    const parsed = commands.publish_draft.schema.safeParse(args);
    if (!parsed.success) return service.invoke("publish_draft", args, token);
    const { overrideReason, ...forward } = parsed.data;
    const decision = gateDecision(
      await lintFor(token, forward.draftID, forward.version),
      overrideReason,
    );
    if (!decision.allowed) return { ok: false, error: decision.error };
    const response = await service.invoke("publish_draft", forward, token);
    return response.ok && response.result && typeof response.result === "object"
      ? {
          ...response,
          result: { ...response.result, quality: decision.quality },
        }
      : response;
  }
  async function invoke(name, args, token) {
    if (name === "screenshot_draft")
      return screenshotDraft(service, previewWorkerURL, args, token, quality);
    if (name === "publish_draft") return publishDraft(args, token);
    const response = await service.invoke(name, args, token);
    if (
      response.ok &&
      (["prepare_draft", "update_draft", "read_draft"].includes(name) ||
        (name === "render" && typeof response.result?.draftID === "string"))
    ) {
      const draft = response.result;
      return {
        ...response,
        result: {
          ...draft,
          previewURL: `${origin}/preview#${previews.issue(token, draft)}`,
        },
      };
    }
    return response;
  }
  const rate = new Map();
  const interval = setInterval(() => rate.clear(), 60000);
  interval.unref();
  server.on("close", () => clearInterval(interval));
  function allowed(req) {
    return !req.headers.origin || req.headers.origin === origin;
  }
  function limited(req, scope = "all", limit = 300) {
    const key = `${scope}:${clientIP(req)}`,
      count = (rate.get(key) || 0) + 1;
    if (rate.size > 2000 && !rate.has(key)) fail("capacity", "Service busy.");
    rate.set(key, count);
    if (count > limit)
      fail("rate_limit", "Too many requests. Try again shortly.");
  }
  async function handle(req, res) {
    const path = new URL(req.url, origin).pathname;
    if (oauth?.paths.has(path)) {
      try {
        limited(req, "oauth", 60);
        await oauth.handle(req, res);
      } catch {
        if (!res.headersSent)
          send(res, 429, {
            error: "Authorization unavailable. Retry shortly.",
          });
      }
      return true;
    }
    if (path === "/agent" || path === "/agent/quickstart") {
      send(res, 200, browserQuickstart(origin), "text/plain; charset=utf-8");
      return true;
    }
    if (path === "/SKILL.md") {
      send(res, 200, instructions(origin), "text/plain; charset=utf-8");
      return true;
    }
    if (path === "/agent.json") {
      send(res, 200, instructionsJson(origin), "application/json");
      return true;
    }
    if (path === "/healthz") {
      const healthy = await service.health();
      send(res, healthy ? 200 : 503, { ok: healthy });
      return true;
    }
    if (
      !path.startsWith("/control/") &&
      path !== "/mcp" &&
      !(oauth && path === "/mcp/oauth")
    )
      return false;
    try {
      const isMcp = path === "/mcp" || (oauth && path === "/mcp/oauth");
      const requestOrigin = req.headers.origin;
      if (
        isMcp ? requestOrigin && !mcpOrigins.has(requestOrigin) : !allowed(req)
      )
        fail("forbidden", "Origin is not allowed.");
      if (isMcp && requestOrigin) {
        res.setHeader("Access-Control-Allow-Origin", requestOrigin);
        res.setHeader("Vary", "Origin");
        res.setHeader(
          "Access-Control-Allow-Methods",
          "POST, GET, DELETE, OPTIONS",
        );
        res.setHeader(
          "Access-Control-Allow-Headers",
          "content-type, mcp-session-id, mcp-protocol-version, authorization",
        );
        res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");
      }
      if (isMcp && req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return true;
      }
      limited(req, "all", Number(process.env.NOVA_REQUESTS_PER_MINUTE || 300));
      if (path === "/control/draft-preview") {
        if (req.method !== "POST") fail("invalid_request", "Use POST.");
        const token = /^Bearer ([A-Za-z0-9_-]{60,2048})$/.exec(
          req.headers.authorization || "",
        )?.[1];
        const grant = previews.read(token);
        const response = await service.invoke(
          "read_draft",
          { draftID: grant.draftID },
          grant.controlToken,
        );
        if (!response.ok) {
          if (response.error?.code === "busy")
            fail(
              "busy",
              "Canvas is processing another command. Retry this preview read shortly.",
            );
          // Never forward an agent credential or unbounded backend error to a preview.
          fail(
            "preview_unavailable",
            "The draft is unavailable. Keep the original canvas online and request a current preview link.",
          );
        }
        if (
          response.result.version !== grant.version ||
          response.result.expiresAt <= Date.now()
        )
          fail(
            "preview_expired",
            "This draft version has expired or changed. Request a current preview link.",
          );
        const { draftID, version, expiresAt, component, display } =
          response.result;
        send(res, 200, {
          ok: true,
          result: {
            draftID,
            version,
            expiresAt,
            component,
            display,
          },
        });
        return true;
      }
      if (path.startsWith("/control/local/") && req.method === "POST") {
        limited(req, "local-connector", 20);
        const action = path.slice("/control/local/".length);
        if (action === "start") {
          limited(req, "local-enroll", 5);
          if (
            !process.env.NOVA_CONNECTOR_STATE_PATH &&
            process.env.NOVA_REQUIRE_BROWSER_CHECK === "1"
          )
            fail(
              "unavailable",
              "Local connector enrollment is not configured.",
            );
          send(res, 200, connectors.start(origin));
        } else if (action === "approve") {
          if (req.headers.origin !== origin)
            fail("forbidden", "Use the approval page.");
          const b = await body(req);
          send(
            res,
            200,
            await connectors.approve(b.id, b.approval, () =>
              verification.verify(req),
            ),
          );
        } else if (action === "poll") {
          const b = await body(req);
          send(res, 200, connectors.poll(b.id, b.poll));
        } else if (action === "launch-ticket") {
          // Public, bounded admission for a fresh anonymous canvas only.
          // Used by local Cast launch and by /appliance (Cast Streaming host
          // presentation) so pairing works without Turnstile / without requiring
          // CAF registration. appID is included when configured; null otherwise.
          // This is not proof of LAN access or authority over an existing screen.
          if (req.headers.origin && req.headers.origin !== origin)
            fail("forbidden", "Use the local Canvas connector.");
          limited(req, "cast", 10);
          const configured = /^[A-Fa-f0-9]{8}$/.test(castAppID);
          send(res, 200, {
            ticket: tickets.issue(),
            appID: configured ? castAppID : null,
          });
        } else if (action === "ticket") {
          connectors.verify(bearer(req));
          if (!/^[A-Fa-f0-9]{8}$/.test(castAppID))
            fail("unavailable", "Cast receiver is not configured.");
          limited(req, "cast", 10);
          send(res, 200, { ticket: tickets.issue(), appID: castAppID });
        } else if (action === "revoke") {
          connectors.revoke(bearer(req));
          send(res, 200, { revoked: true });
        } else fail("not_found", "Unknown connector operation.");
        return true;
      }
      if (path === "/control/cast-config" && req.method === "GET") {
        send(res, 200, {
          appID: /^[A-Fa-f0-9]{8}$/.test(castAppID) ? castAppID : null,
        });
        return true;
      }
      if (path === "/control/cast-ticket" && req.method === "POST") {
        if (
          req.headers.origin !== origin ||
          !/^[A-Fa-f0-9]{8}$/.test(castAppID)
        )
          fail("forbidden", "Cast is not available.");
        limited(req, "cast", 10);
        await verification.verify(req);
        send(res, 200, { ticket: tickets.issue() });
        return true;
      }
      if (path === "/control/browser-config" && req.method === "GET") {
        send(res, 200, { siteKey: verification.siteKey });
        return true;
      }
      if (path === "/control/owner") {
        if (req.headers.origin !== origin)
          fail("forbidden", "Open this screen in the browser to pair.");
        if (req.method === "DELETE") {
          await service.revokeOwner(bearer(req));
          send(res, 200, { ok: true });
          return true;
        }
        if (req.method === "PATCH") {
          const token = bearer(req);
          const resumed = await service.resumeOwner(token);
          if (!resumed.ok) {
            send(res, errorStatus(resumed.error.code), resumed);
          } else {
            send(res, 200, {
              ...resumed.result,
              ownerToken: token,
              origin,
              socketURL: `${socketOrigin.replace(/^http/, "ws")}/control/socket`,
            });
          }
          return true;
        }
        if (req.method !== "POST") fail("invalid_request", "Use POST.");
        limited(
          req,
          "create",
          Number(process.env.NOVA_CREATE_PER_MINUTE || 10),
        );
        if (req.headers["x-nova-cast-ticket"] !== undefined) {
          // Tickets admit a fresh canvas whether or not CAF is configured
          // (appliance / Cast Streaming host presentation uses the same path).
          if (!tickets.consume(req.headers["x-nova-cast-ticket"]))
            fail(
              "forbidden",
              "Cast launch expired. Cast again from your browser.",
            );
          // A launch ticket may create a fresh canvas only; it cannot replace one.
          if (bearer(req))
            fail("forbidden", "Cast requires a separate canvas.");
        } else await verification.verify(req);
        send(res, 200, {
          ...(await service.create(bearer(req))),
          origin,
          socketURL: `${socketOrigin.replace(/^http/, "ws")}/control/socket`,
        });
        return true;
      }
      if (path === "/mcp" || (oauth && path === "/mcp/oauth")) {
        let oauthToken;
        if (path === "/mcp/oauth") {
          try {
            oauthToken = (await oauth.provider.verifyAccessToken(bearer(req)))
              .extra.controlToken;
          } catch {
            res.setHeader(
              "WWW-Authenticate",
              `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp/oauth"`,
            );
            send(res, 401, { error: "invalid_token" });
            return true;
          }
        }
        if (req.method !== "POST") {
          send(res, 405, { error: "Use Streamable HTTP POST." });
          return true;
        }
        const mcp = new McpServer(
          { name: "nova-canvas", title: "Canvas", version: "1.0.0" },
          { instructions: hostedMcpInstructions },
        );
        for (const [name, command] of Object.entries(commands)) {
          // Explicit allowlist: readOnlyHint alone never grants anonymous access.
          const publicCommand = name === "claim_canvas";
          if (oauthToken && ["claim_canvas", "pairing_status"].includes(name))
            continue;
          const inputSchema =
            publicCommand || oauthToken
              ? command.schema
              : command.schema.safeExtend({
                  controlToken: z.string().min(20).max(200),
                });
          mcp.registerTool(
            name,
            { ...toolMetadata[name], inputSchema },
            async (input) => {
              try {
                const { controlToken, ...args } = input;
                limited(
                  req,
                  name === "claim_canvas"
                    ? "claim"
                    : name === "pairing_status"
                      ? "status"
                      : name === "screenshot_draft"
                        ? "screenshot"
                        : "command",
                  name === "claim_canvas"
                    ? Number(process.env.NOVA_CLAIM_PER_MINUTE || 30)
                    : name === "pairing_status"
                      ? Number(process.env.NOVA_STATUS_PER_MINUTE || 60)
                      : name === "screenshot_draft"
                        ? 10
                        : Number(process.env.NOVA_COMMANDS_PER_MINUTE || 300),
                );
                const result = await invoke(
                  name,
                  args,
                  oauthToken || controlToken,
                );
                if (
                  name === "screenshot_draft" &&
                  result.ok &&
                  result.result?.image
                ) {
                  const { image, ...details } = result.result;
                  return {
                    content: [
                      { type: "image", mimeType: "image/png", data: image },
                      {
                        type: "text",
                        text: JSON.stringify({ ok: true, result: details }),
                      },
                    ],
                  };
                }
                return {
                  content: [{ type: "text", text: JSON.stringify(result) }],
                  isError: !result.ok,
                };
              } catch (error) {
                return {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        ok: false,
                        error: {
                          code: error.code || "invalid_request",
                          message:
                            error instanceof ControlError
                              ? error.message
                              : "Invalid command.",
                        },
                      }),
                    },
                  ],
                  isError: true,
                };
              }
            },
          );
        }
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        res.on("close", () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, await body(req));
        return true;
      }
      if (req.method !== "POST") fail("invalid_request", "Use POST.");
      const name = path.slice("/control/".length);
      limited(
        req,
        name === "claim_canvas"
          ? "claim"
          : name === "pairing_status"
            ? "status"
            : name === "screenshot_draft"
              ? "screenshot"
              : "command",
        name === "claim_canvas"
          ? Number(process.env.NOVA_CLAIM_PER_MINUTE || 30)
          : name === "pairing_status"
            ? Number(process.env.NOVA_STATUS_PER_MINUTE || 60)
            : name === "screenshot_draft"
              ? 10
              : Number(process.env.NOVA_COMMANDS_PER_MINUTE || 300),
      );
      const result = await invoke(name, await body(req), bearer(req));
      send(res, result.ok ? 200 : errorStatus(result.error?.code), result);
      return true;
    } catch (error) {
      const code = error.code || "invalid_request";
      send(res, errorStatus(code), {
        ok: false,
        error: {
          code,
          message:
            error instanceof ControlError || error instanceof ConnectionError
              ? error.message
              : "Invalid request.",
        },
      });
      return true;
    }
  }
  return { handle, service };
}
