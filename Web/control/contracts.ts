// Layer contracts for the control plane.
//
// Transport (HTTP routes, MCP adapter, render relay) and auth (OAuth) depend on
// these narrow interfaces, never on ConnectionClient directly, so each layer
// can be tested with an in-memory double and the session store (today: the
// Elixir ConnectionService) can be replaced without touching callers.

/** Injectable time source, epoch milliseconds. */
export type Clock = () => number;

/** JSON-compatible value as accepted by the connection service. */
export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/**
 * Error codes shared by the control plane and the connection service. The
 * union is open (`string & {}`) because the Elixir service owns the full set;
 * the named members are the ones Node maps to HTTP statuses or branches on.
 */
export type ControlErrorCode =
  | "unauthorized"
  | "forbidden"
  | "code_already_claimed"
  | "code_expired"
  | "code_unknown"
  | "code_malformed"
  | "rate_limit"
  | "capacity"
  | "unavailable"
  | "unknown_outcome"
  | "invalid_request"
  | "invalid_pairing"
  | "not_found"
  | "busy"
  | "preview_failed"
  | "preview_unavailable"
  | "preview_expired"
  | (string & {});

export interface CommandFailure {
  code: ControlErrorCode;
  message: string;
}

/** Envelope returned by every connection service action. */
export type CommandResult<T = unknown> =
  { ok: true; result: T } | { ok: false; error: CommandFailure };

/** Executes an agent command against a screen session. */
export interface CommandInvoker {
  /**
   * Validates `input` for `name` and forwards it. Throws a coded error for an
   * unknown command or invalid arguments before any network effect.
   * A failed result with code `unknown_outcome` means effects may exist.
   */
  invoke(
    name: string,
    input: unknown,
    token?: string | null,
  ): Promise<CommandResult>;
}

/** A freshly created, unclaimed canvas. `ownerToken` and `code` are secrets. */
export interface CreatedCanvas {
  ownerToken: string;
  /** One-time pairing code shown on the screen. */
  code: string;
  /** Epoch milliseconds after which the pairing code is void. */
  expiresAt: number;
}

export interface ResumedOwner {
  claimed: boolean;
}

/** Owner (browser) session lifecycle held by the session store. */
export interface OwnerSessions {
  /** Creates a canvas, optionally replacing a previous owner's. Throws on failure. */
  create(previousOwner?: string): Promise<CreatedCanvas>;
  /** Resolves an owner token without throwing; `ok: false` means not resumable. */
  resumeOwner(
    ownerToken: string | undefined,
  ): Promise<CommandResult<ResumedOwner>>;
  /** Revokes an owner token. Throws on failure. */
  revokeOwner(ownerToken: string | undefined): Promise<void>;
}

export interface HealthProbe {
  health(): Promise<boolean>;
}

/** Everything the HTTP/MCP transport needs from the session store. */
export interface CanvasBackend
  extends CommandInvoker, OwnerSessions, HealthProbe {}

/** An Error carrying a machine-readable control code. */
export interface CodedError extends Error {
  code: ControlErrorCode;
}

/** Creates an Error carrying a control code, as thrown across layers. */
export function codedError(
  code: ControlErrorCode,
  message: string,
): CodedError {
  return Object.assign(new Error(message), { code });
}
