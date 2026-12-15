// Hosted MCP OAuth: binds an OAuth client to one screen's control token.
// Screen credentials never enter OAuth tool schemas, redirects or browser storage.
import express, { type Request, type Response } from "express";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type {
  OAuthClientInformationFull,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { clientIP } from "./browser-check.ts";
import { commands } from "./commands.mjs";
import type { Clock, CommandInvoker } from "./contracts.ts";
import {
  encryptedFilePersistence,
  type OAuthStatePersistence,
  OAuthState,
} from "./oauth-store.ts";

export const SCOPE = "canvas:control";
const DAY = 86400000;
const ACCESS_TTL = 3600000;
const REFRESH_LIFETIME = 30 * DAY;
const CLIENT_TTL = 30 * DAY;
const CONSENT_TTL = 600000;
const CODE_TTL = 60000;
const MAX_APPROVAL_ATTEMPTS = 5;

/** Paths this module answers; the control router dispatches on membership. */
export const OAUTH_PATHS: ReadonlySet<string> = new Set([
  "/authorize",
  "/token",
  "/register",
  "/revoke",
  "/oauth/approve",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource/mcp/oauth",
]);

export interface CanvasOAuthOptions {
  origin: string;
  /** Only claim_canvas is invoked; no other session-store access is needed. */
  service: Pick<CommandInvoker, "invoke">;
  now?: Clock;
  /** Encrypted snapshot path; omit for memory-only grants. */
  path?: string;
  secret?: string;
  /** Overrides `path`/`secret` with a custom persistence backend. */
  persistence?: OAuthStatePersistence;
}

export interface CanvasOAuth {
  provider: OAuthServerProvider;
  paths: ReadonlySet<string>;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

const random = () => randomBytes(32).toString("base64url");
const hash = (value: string | undefined) =>
  createHash("sha256")
    .update(value || "")
    .digest("hex");
const escape = (value: unknown) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
const unsupportedScope = (scopes: string[] | undefined) =>
  scopes?.some((s) => s !== SCOPE) ?? false;

function invalidRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol !== "https:" || !!u.username || !!u.password || !!u.hash;
  } catch {
    return true;
  }
}

export function consentPage({
  clientName,
  destination,
  transaction,
}: {
  clientName: string | undefined;
  destination: string;
  transaction: string;
}): string {
  return `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Canvas Cast</title><style>html{color-scheme:dark}body{max-width:32rem;margin:12vh auto;padding:1.5rem;background:#0a0a0a;color:#eee;font:18px/1.5 system-ui}input,button{display:block;box-sizing:border-box;width:100%;padding:1rem;margin:1rem 0;font:inherit}button{cursor:pointer}small{overflow-wrap:anywhere;color:#aaa}</style><h1>Connect Canvas Cast</h1><p>${escape(clientName || "This application")} is requesting control of one screen, including creating content and executing scripts inside its components.</p><small>Application destination: ${escape(destination)}</small><p>Enter a fresh pairing code from the screen you want to control. Disconnect from the screen to revoke access.</p><form method="post" action="/oauth/approve"><input type="hidden" name="transaction" value="${transaction}"><label>Screen pairing code <input name="pairingCode" required maxlength="80" autocomplete="off"></label><button>Connect this screen</button></form></html>`;
}

export function canvasOAuth({
  origin,
  service,
  now = Date.now,
  path = process.env.NOVA_OAUTH_STATE_PATH,
  secret = process.env.NOVA_CONTROL_SECRET,
  persistence = path
    ? encryptedFilePersistence({ path, secret, origin })
    : undefined,
}: CanvasOAuthOptions): CanvasOAuth {
  const resource = `${origin}/mcp/oauth`;
  const state = new OAuthState(now, persistence);

  function checkResource(value: URL | string | undefined) {
    if (value && String(value) !== resource)
      throw new InvalidGrantError("Invalid resource.");
  }

  function issue(
    clientID: string,
    controlToken: string,
    family = random(),
    expires = now() + REFRESH_LIFETIME,
  ): OAuthTokens {
    const access = random(),
      renewal = random();
    const accessTTL = Math.min(ACCESS_TTL, expires - now());
    state.tokens.put(
      hash(access),
      { clientID, controlToken, family },
      accessTTL,
    );
    state.refresh.put(
      hash(renewal),
      { clientID, controlToken, family, used: false },
      expires - now(),
    );
    state.save();
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.floor(accessTTL / 1000),
      refresh_token: renewal,
      scope: SCOPE,
    };
  }

  const provider: OAuthServerProvider = {
    clientsStore: {
      async getClient(id) {
        const item = state.clients.peek(id);
        return item && item.expires > now() ? item.client : undefined;
      },
      async registerClient(metadata) {
        // The SDK assigns client_id before calling the store.
        const client = metadata as OAuthClientInformationFull;
        if (
          !client.client_id ||
          !client.redirect_uris?.length ||
          client.redirect_uris.length > 10 ||
          client.redirect_uris.some(invalidRedirect)
        )
          throw new InvalidClientMetadataError(
            "Use exact HTTPS redirect URIs without fragments.",
          );
        state.clients.put(client.client_id, { client }, CLIENT_TTL);
        state.save();
        return client;
      },
    },

    async authorize(client, params, res) {
      checkResource(params.resource);
      if (unsupportedScope(params.scopes))
        throw new InvalidScopeError("Unsupported scope.");
      const id = random(),
        csrf = random();
      state.pending.put(
        hash(id),
        { client, params, csrf: hash(csrf), claimKey: random(), busy: false },
        CONSENT_TTL,
      );
      const destination = new URL(params.redirectUri).origin;
      res.cookie("nova_oauth", csrf, {
        httpOnly: true,
        secure: origin.startsWith("https:"),
        sameSite: "lax",
        maxAge: CONSENT_TTL,
        path: "/oauth/approve",
      });
      res.set({
        "Cache-Control": "no-store",
        "Referrer-Policy": "same-origin",
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${destination}; frame-ancestors 'none'; base-uri 'none'`,
      });
      res.type("html").send(
        consentPage({
          clientName: client.client_name,
          destination,
          transaction: id,
        }),
      );
    },

    async challengeForAuthorizationCode(client, code) {
      const item = state.codes.get(hash(code));
      if (item.clientID !== client.client_id)
        throw new InvalidGrantError("Invalid authorization.");
      return item.challenge;
    },

    async exchangeAuthorizationCode(
      client,
      code,
      _verifier,
      redirectUri,
      requestedResource,
    ) {
      checkResource(requestedResource);
      const key = hash(code),
        item = state.codes.get(key);
      if (
        item.clientID !== client.client_id ||
        redirectUri !== item.redirectUri
      )
        throw new InvalidGrantError("Invalid authorization.");
      state.codes.delete(key);
      return issue(client.client_id, item.controlToken);
    },

    async exchangeRefreshToken(client, token, scopes, requestedResource) {
      checkResource(requestedResource);
      if (unsupportedScope(scopes))
        throw new InvalidScopeError("Unsupported scope.");
      const item = state.refresh.get(hash(token));
      if (item.clientID !== client.client_id)
        throw new InvalidGrantError("Invalid authorization.");
      if (item.used) {
        // Replay of a rotated refresh token: assume theft, end the family.
        state.revokeFamily(item.family);
        throw new InvalidGrantError(
          "Refresh token was already used. Connect again.",
        );
      }
      item.used = true;
      return issue(item.clientID, item.controlToken, item.family, item.expires);
    },

    async verifyAccessToken(token) {
      try {
        const item = state.tokens.get(hash(token));
        return {
          token,
          clientId: item.clientID,
          scopes: [SCOPE],
          expiresAt: Math.floor(item.expires / 1000),
          resource: new URL(resource),
          extra: { controlToken: item.controlToken },
        };
      } catch {
        throw new InvalidTokenError("Connect Canvas Cast again.");
      }
    },

    async revokeToken(client, request) {
      const key = hash(request.token);
      const item = state.tokens.peek(key) || state.refresh.peek(key);
      if (item?.clientID === client.client_id) state.revokeFamily(item.family);
    },
  };

  async function approve(req: Request, res: Response) {
    try {
      if (req.headers.origin !== origin) throw new Error();
      const body = req.body as Record<string, unknown>;
      const transaction = String(body.transaction ?? "");
      const item = state.pending.get(hash(transaction));
      const cookie = /(?:^|;\s*)nova_oauth=([A-Za-z0-9_-]+)/.exec(
        req.headers.cookie || "",
      )?.[1];
      if (
        hash(cookie) !== item.csrf ||
        item.busy ||
        (item.attempts || 0) >= MAX_APPROVAL_ATTEMPTS
      )
        throw new Error();
      item.attempts = (item.attempts || 0) + 1;
      item.busy = true;
      try {
        const label = commands.claim_canvas.schema.shape.agentName.safeParse(
          item.client.client_name,
        );
        const result = await service.invoke("claim_canvas", {
          code: String(body.pairingCode || "").replace(/\s/g, ""),
          claimKey: item.claimKey,
          ...(label.success && label.data ? { agentName: label.data } : {}),
        });
        const controlToken = result.ok
          ? (result.result as { controlToken?: unknown } | null)?.controlToken
          : undefined;
        if (typeof controlToken !== "string" || !controlToken)
          throw new Error();
        const code = random();
        state.codes.put(
          hash(code),
          {
            clientID: item.client.client_id,
            controlToken,
            challenge: item.params.codeChallenge,
            redirectUri: item.params.redirectUri,
          },
          CODE_TTL,
        );
        state.save();
        state.pending.delete(hash(transaction));
        const url = new URL(item.params.redirectUri);
        url.searchParams.set("code", code);
        if (item.params.state) url.searchParams.set("state", item.params.state);
        res.set("Referrer-Policy", "no-referrer").redirect(303, url.href);
      } finally {
        item.busy = false;
      }
    } catch {
      res
        .status(400)
        .type("text")
        .send(
          "Could not connect this screen. Check the fresh pairing code and restart authorization.",
        );
    }
  }

  const rateLimit = {
    keyGenerator: (req: Request) => hash(clientIP(req)),
  };
  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  app.post(
    "/oauth/approve",
    express.urlencoded({ extended: false, limit: "2kb" }),
    approve,
  );
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(origin),
      resourceServerUrl: new URL(resource),
      scopesSupported: [SCOPE],
      resourceName: "Canvas Cast",
      clientRegistrationOptions: { rateLimit },
      authorizationOptions: { rateLimit },
      tokenOptions: { rateLimit },
      revocationOptions: { rateLimit },
    }),
  );

  return {
    provider,
    paths: OAUTH_PATHS,
    handle: (req, res) =>
      new Promise<void>((resolve, reject) => {
        res.once("finish", resolve);
        app(req as Request, res as Response, (error?: unknown) =>
          error ? reject(error) : resolve(),
        );
      }),
  };
}
