import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { codedError } from "./contracts.ts";

/** Client address for rate limiting; trusts the proxy header only when configured. */
export function clientIP(
  req: Pick<IncomingMessage, "headers" | "socket">,
): string {
  const forwarded = req.headers["x-nova-client-ip"];
  return process.env.NOVA_TRUST_PROXY === "1" &&
    typeof forwarded === "string" &&
    isIP(forwarded)
    ? forwarded
    : req.socket.remoteAddress || "unknown";
}

export interface BrowserVerifier {
  /** Turnstile site key for the page, or null when verification is off. */
  readonly siteKey: string | null;
  /** Resolves when the request carries a valid token; throws a coded error otherwise. */
  verify(req: IncomingMessage): Promise<void>;
}

export interface BrowserCheckOptions {
  origin: string;
  env?: NodeJS.ProcessEnv;
  request?: typeof globalThis.fetch;
}

interface SiteverifyResult {
  success?: unknown;
  hostname?: unknown;
  action?: unknown;
}

const SITEVERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const TURNSTILE_ACTION = "nova_canvas";

export function browserCheck({
  origin,
  env = process.env,
  request = fetch,
}: BrowserCheckOptions): BrowserVerifier {
  const required =
    env.NOVA_REQUIRE_BROWSER_CHECK === "1" || !!env.NOVA_TURNSTILE_SITE_KEY;
  const siteKey = env.NOVA_TURNSTILE_SITE_KEY;
  const secret = env.NOVA_TURNSTILE_SECRET;
  if (required && (!siteKey || !secret))
    throw Error("Browser verification configuration is incomplete.");
  const hostname = new URL(origin).hostname;
  return {
    siteKey: required ? siteKey! : null,
    async verify(req) {
      if (!required) return;
      const token = req.headers["x-nova-browser-token"];
      if (typeof token !== "string" || !token.length || token.length > 2048)
        throw codedError(
          "forbidden",
          "Browser verification required. Reconnect to try again.",
        );
      let result: SiteverifyResult | null;
      try {
        const response = await request(SITEVERIFY_URL, {
          method: "POST",
          body: new URLSearchParams({
            secret: secret!,
            response: token,
            remoteip: clientIP(req),
          }),
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw Error();
        result = (await response.json()) as SiteverifyResult | null;
      } catch {
        throw codedError(
          "unavailable",
          "Browser verification is unavailable. Reconnect to try again.",
        );
      }
      if (
        result?.success !== true ||
        result.hostname !== hostname ||
        result.action !== TURNSTILE_ACTION
      )
        throw codedError(
          "forbidden",
          "Browser verification failed. Reconnect to try again.",
        );
    },
  };
}
