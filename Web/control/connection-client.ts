import { parseCommand } from "./commands.mjs";
import type {
  CanvasBackend,
  CodedError,
  CommandResult,
  ControlErrorCode,
  CreatedCanvas,
  ResumedOwner,
} from "./contracts.ts";

export class ConnectionError extends Error implements CodedError {
  readonly code: ControlErrorCode;
  constructor(code: ControlErrorCode, message: string) {
    super(message);
    this.name = "ConnectionError";
    this.code = code;
  }
}

export interface ConnectionClientOptions {
  url?: string;
  secret?: string;
  /** Per-request deadline for actions, in milliseconds. */
  timeout?: number;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: typeof globalThis.fetch;
}

type Action = "create" | "resume" | "revoke" | "invoke";

const interrupted: Record<"invoke" | "other", CommandResult<never>> = {
  invoke: {
    ok: false,
    error: {
      code: "unknown_outcome",
      message:
        "Connection service response was interrupted. Effects may have occurred; do not repeat automatically. Reconnect and inspect the canvas.",
    },
  },
  other: {
    ok: false,
    error: {
      code: "unavailable",
      message: "Connection service is unavailable. Try reconnecting.",
    },
  },
};

// HTTP/MCP remain protocol adapters. Elixir alone owns credentials, sockets,
// expiry, admission, operation deduplication and browser acknowledgement state.
export class ConnectionClient implements CanvasBackend {
  readonly url: URL;
  readonly #secret: string;
  readonly #timeout: number;
  readonly #fetch: typeof globalThis.fetch;

  constructor({
    url = process.env.NOVA_CONTROL_URL,
    secret = process.env.NOVA_CONTROL_SECRET,
    timeout = 28000,
    fetch = globalThis.fetch,
  }: ConnectionClientOptions = {}) {
    if (!url || !secret || secret.length < 32)
      throw Error(
        "Configure NOVA_CONTROL_URL and NOVA_CONTROL_SECRET, or use pnpm start.",
      );
    this.url = new URL(url);
    if (
      !["http:", "https:"].includes(this.url.protocol) ||
      this.url.username ||
      this.url.password
    )
      throw Error("Invalid connection service URL.");
    this.#secret = secret;
    this.#timeout = timeout;
    this.#fetch = fetch;
  }

  async request<T = unknown>(
    action: Action,
    args: Record<string, unknown>,
  ): Promise<CommandResult<T>> {
    try {
      const response = await this.#fetch(
        new URL(`/internal/${action}`, this.url),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.#secret}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(args),
          signal: AbortSignal.timeout(this.#timeout),
          redirect: "error",
        },
      );
      if (!response.ok) throw Error("Connection service unavailable");
      const result: unknown = await response.json();
      if (!isEnvelope(result)) throw Error("Invalid service response");
      return result as CommandResult<T>;
    } catch {
      // Do not retry a command after losing its response: effects may exist.
      return action === "invoke" ? interrupted.invoke : interrupted.other;
    }
  }

  async create(previousOwner?: string): Promise<CreatedCanvas> {
    const response = await this.request<CreatedCanvas>("create", {
      previousOwner,
    });
    if (!response.ok)
      throw new ConnectionError(response.error.code, response.error.message);
    return response.result;
  }

  resumeOwner(
    ownerToken: string | undefined,
  ): Promise<CommandResult<ResumedOwner>> {
    return this.request<ResumedOwner>("resume", { ownerToken });
  }

  async revokeOwner(ownerToken: string | undefined): Promise<void> {
    const response = await this.request("revoke", { ownerToken });
    if (!response.ok)
      throw new ConnectionError(response.error.code, response.error.message);
  }

  async invoke(
    name: string,
    input: unknown,
    token?: string | null,
  ): Promise<CommandResult> {
    // Rejects with a coded error (not_found/invalid_request) before any network effect.
    const args = parseCommand(name, input);
    return this.request("invoke", { name, args, token: token || null });
  }

  async health(): Promise<boolean> {
    try {
      const response = await this.#fetch(
        new URL("/internal/health", this.url),
        {
          headers: { Authorization: `Bearer ${this.#secret}` },
          signal: AbortSignal.timeout(2000),
          redirect: "error",
        },
      );
      return (
        response.ok && ((await response.json()) as { ok?: unknown }).ok === true
      );
    } catch {
      return false;
    }
  }
}

function isEnvelope(value: unknown): value is CommandResult {
  if (typeof value !== "object" || value === null) return false;
  const { ok } = value as { ok?: unknown };
  if (ok === true) return true;
  if (ok !== false) return false;
  const error = (value as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return typeof code === "string" && typeof message === "string";
}
