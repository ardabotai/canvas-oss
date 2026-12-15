import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { codedError, type Clock } from "./contracts.ts";

const token = () => randomBytes(32).toString("base64url");
const hash = (value: unknown) =>
  createHash("sha256").update(String(value)).digest("hex");
const unauthorized = (): never => {
  throw codedError(
    "unauthorized",
    "Connector approval expired or unauthorized.",
  );
};

const ENROLLMENT_TTL = 600000;
const GRANT_LIFETIME = 30 * 86400000;
const MAX_PENDING = 128;
const MAX_GRANTS = 1024;

interface PendingEnrollment {
  /** sha256 of the approval secret carried in the approval URL fragment. */
  approval: string;
  /** sha256 of the poll secret held by the connector. */
  poll: string;
  expiresAt: number;
  token?: string;
  grantExpiresAt?: number;
}

/** Grant-hash to absolute expiry; the on-disk format. */
type Grants = Record<string, number>;

export interface Enrollment {
  id: string;
  poll: string;
  approvalURL: string;
  expiresAt: number;
}

export type PollResult =
  | { status: "pending" }
  | { status: "approved"; token: string; expiresAt: number };

export interface LocalConnectorOptions {
  /** JSON grant file; omit for memory-only grants. */
  path?: string;
  now?: Clock;
}

/**
 * Device-style enrollment for the local connector CLI: the CLI starts and
 * polls, a verified browser approves, and only grant hashes are persisted.
 */
export class LocalConnectors {
  readonly #path: string | undefined;
  readonly #now: Clock;
  readonly #pending = new Map<string, PendingEnrollment>();
  #grants: Grants = {};

  constructor({ path, now = Date.now }: LocalConnectorOptions = {}) {
    this.#path = path;
    this.#now = now;
    if (path) {
      try {
        this.#grants = JSON.parse(readFileSync(path, "utf8")) as Grants;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  #save(): void {
    if (!this.#path) return;
    mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
    writeFileSync(this.#path + ".tmp", JSON.stringify(this.#grants), {
      mode: 0o600,
    });
    renameSync(this.#path + ".tmp", this.#path);
  }

  #prune(): void {
    const now = this.#now();
    for (const [id, p] of this.#pending)
      if (p.expiresAt <= now) this.#pending.delete(id);
    for (const [id, expires] of Object.entries(this.#grants))
      if (expires <= now) delete this.#grants[id];
  }

  start(origin: string): Enrollment {
    this.#prune();
    if (
      this.#pending.size >= MAX_PENDING ||
      Object.keys(this.#grants).length >= MAX_GRANTS
    )
      throw codedError("capacity", "Connector capacity reached.");
    const id = token(),
      approval = token(),
      poll = token();
    const expiresAt = this.#now() + ENROLLMENT_TTL;
    this.#pending.set(id, {
      approval: hash(approval),
      poll: hash(poll),
      expiresAt,
    });
    return {
      id,
      poll,
      approvalURL: origin + "/connect-local#" + id + "." + approval,
      expiresAt,
    };
  }

  /** Approves an enrollment after `verify` (browser check) passes. Idempotent. */
  async approve(
    id: unknown,
    approval: unknown,
    verify: () => Promise<void>,
  ): Promise<{ approved: true }> {
    const p = this.#pending.get(String(id));
    if (!p || p.expiresAt <= this.#now() || p.approval !== hash(approval))
      unauthorized();
    await verify();
    // The enrollment may have expired or been revoked while verifying.
    if (this.#pending.get(String(id)) !== p || p!.expiresAt <= this.#now())
      unauthorized();
    const pending = p!;
    if (!pending.token) {
      pending.token = token();
      pending.grantExpiresAt = this.#now() + GRANT_LIFETIME;
      this.#grants[hash(pending.token)] = pending.grantExpiresAt;
      try {
        this.#save();
      } catch (error) {
        delete this.#grants[hash(pending.token)];
        delete pending.token;
        throw error;
      }
    }
    return { approved: true };
  }

  poll(id: unknown, key: unknown): PollResult {
    const p = this.#pending.get(String(id));
    if (!p || p.expiresAt <= this.#now() || p.poll !== hash(key))
      return unauthorized();
    return p.token
      ? { status: "approved", token: p.token, expiresAt: p.grantExpiresAt! }
      : { status: "pending" };
  }

  /** Throws `unauthorized` unless `value` is a live connector grant. */
  verify(value: string | undefined): void {
    this.#prune();
    if (!value || !this.#grants[hash(value)]) unauthorized();
  }

  revoke(value: string | undefined): void {
    this.verify(value);
    delete this.#grants[hash(value)];
    this.#save();
    for (const [id, p] of this.#pending)
      if (p.token === value) this.#pending.delete(id);
  }
}
