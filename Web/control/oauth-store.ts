// OAuth grant state for the hosted MCP authorization server.
//
// The store owns expiry, capacity and snapshotting; persistence is a separate
// port so the encrypted single-file backend can be swapped (for example for a
// shared store when Node runs more than one replica) without touching the
// OAuth provider. The v1 encrypted file format is preserved byte-compatibly so
// existing production grants survive the TypeScript migration.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { InvalidGrantError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Clock } from "./contracts.ts";

type Expiring = { expires: number };

export interface ClientGrant {
  client: OAuthClientInformationFull;
}
/** Consent transaction between /authorize and /oauth/approve. Never persisted. */
export interface PendingGrant {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  /** sha256 of the CSRF cookie value. */
  csrf: string;
  claimKey: string;
  busy: boolean;
  attempts?: number;
}
export interface CodeGrant {
  clientID: string;
  controlToken: string;
  challenge: string;
  redirectUri: string;
}
export interface AccessGrant {
  clientID: string;
  controlToken: string;
  family: string;
}
export interface RefreshGrant extends AccessGrant {
  used: boolean;
}

export const GRANT_CAPACITY = 1000;

/**
 * Map whose entries carry an absolute expiry. Lookups through `get` enforce
 * expiry; `peek` returns the raw entry for callers that check it themselves.
 * Stored objects are returned by reference so callers may mark them (e.g. a
 * refresh token as used) before the next snapshot.
 */
export class ExpiringMap<T extends object> {
  readonly #items = new Map<string, T & Expiring>();
  readonly #now: Clock;
  readonly #capacity: number;

  constructor(now: Clock, capacity = GRANT_CAPACITY) {
    this.#now = now;
    this.#capacity = capacity;
  }

  get size(): number {
    return this.#items.size;
  }

  /** Prunes expired entries, then stores `value` for `ttl` ms. */
  put(key: string, value: T, ttl: number): T & Expiring {
    const now = this.#now();
    for (const [k, v] of this.#items)
      if (v.expires <= now) this.#items.delete(k);
    if (this.#items.size >= this.#capacity)
      throw new InvalidGrantError("Authorization capacity reached. Try later.");
    const item = { ...value, expires: now + ttl };
    this.#items.set(key, item);
    return item;
  }

  /** Returns a live entry or deletes it and throws `InvalidGrantError`. */
  get(key: string): T & Expiring {
    const value = this.#items.get(key);
    if (!value || value.expires <= this.#now()) {
      this.#items.delete(key);
      throw new InvalidGrantError("Authorization expired. Connect again.");
    }
    return value;
  }

  peek(key: string): (T & Expiring) | undefined {
    return this.#items.get(key);
  }

  delete(key: string): boolean {
    return this.#items.delete(key);
  }

  deleteWhere(predicate: (value: T & Expiring) => boolean): void {
    for (const [key, value] of this.#items)
      if (predicate(value)) this.#items.delete(key);
  }

  entries(): [string, T & Expiring][] {
    return [...this.#items];
  }

  /** Loads snapshot entries, skipping any that have already expired. */
  restore(entries: Iterable<[string, T & Expiring]>): void {
    const now = this.#now();
    for (const [key, value] of entries)
      if (value.expires > now) this.#items.set(key, value);
  }
}

export interface OAuthSnapshot {
  version: 1;
  clients: [string, ClientGrant & Expiring][];
  codes: [string, CodeGrant & Expiring][];
  tokens: [string, AccessGrant & Expiring][];
  refresh: [string, RefreshGrant & Expiring][];
}

/** Durable storage port for OAuth grants. */
export interface OAuthStatePersistence {
  /** Returns the last snapshot, or undefined when none exists. Throws if unreadable. */
  load(): OAuthSnapshot | undefined;
  save(snapshot: OAuthSnapshot): void;
}

export const memoryOnly: OAuthStatePersistence = {
  load: () => undefined,
  save: () => {},
};

export class OAuthState {
  readonly clients: ExpiringMap<ClientGrant>;
  readonly pending: ExpiringMap<PendingGrant>;
  readonly codes: ExpiringMap<CodeGrant>;
  readonly tokens: ExpiringMap<AccessGrant>;
  readonly refresh: ExpiringMap<RefreshGrant>;
  readonly #persistence: OAuthStatePersistence;

  constructor(now: Clock, persistence: OAuthStatePersistence = memoryOnly) {
    this.clients = new ExpiringMap(now);
    this.pending = new ExpiringMap(now);
    this.codes = new ExpiringMap(now);
    this.tokens = new ExpiringMap(now);
    this.refresh = new ExpiringMap(now);
    this.#persistence = persistence;
    const snapshot = persistence.load();
    if (snapshot) {
      this.clients.restore(snapshot.clients);
      this.codes.restore(snapshot.codes);
      this.tokens.restore(snapshot.tokens);
      this.refresh.restore(snapshot.refresh);
    }
  }

  /** Revokes every access and refresh token issued from one authorization. */
  revokeFamily(family: string): void {
    this.tokens.deleteWhere((item) => item.family === family);
    this.refresh.deleteWhere((item) => item.family === family);
    this.save();
  }

  save(): void {
    this.#persistence.save({
      version: 1,
      clients: this.clients.entries(),
      codes: this.codes.entries(),
      tokens: this.tokens.entries(),
      refresh: this.refresh.entries(),
    });
  }
}

const SNAPSHOT_KEYS = ["clients", "codes", "tokens", "refresh"] as const;

/**
 * AES-256-GCM snapshot file: iv(12) | tag(16) | ciphertext. The key is bound to
 * the service secret and public origin, so a copied file is useless elsewhere.
 * Writes are atomic (exclusive temp file, then rename) with 0600 permissions.
 */
export function encryptedFilePersistence({
  path,
  secret,
  origin,
}: {
  path: string;
  secret: string | undefined;
  origin: string;
}): OAuthStatePersistence {
  if (!secret || secret.length < 32)
    throw new Error("OAuth persistence requires a strong service secret.");
  const key = createHash("sha256")
    .update(`${secret}:nova-oauth:${origin}`)
    .digest();
  return {
    load() {
      let bytes: Buffer;
      try {
        bytes = readFileSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw new Error("Cannot load OAuth state safely.");
      }
      try {
        const decipher = createDecipheriv(
          "aes-256-gcm",
          key,
          bytes.subarray(0, 12),
        );
        decipher.setAuthTag(bytes.subarray(12, 28));
        const data = JSON.parse(
          Buffer.concat([
            decipher.update(bytes.subarray(28)),
            decipher.final(),
          ]).toString(),
        ) as Partial<OAuthSnapshot> | null;
        if (data?.version !== 1) throw new Error("Unsupported OAuth state.");
        for (const name of SNAPSHOT_KEYS)
          if (!Array.isArray(data[name]))
            throw new Error("Corrupt OAuth state.");
        return data as OAuthSnapshot;
      } catch {
        throw new Error("Cannot load OAuth state safely.");
      }
    },
    save(snapshot) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const encrypted = Buffer.concat([
        cipher.update(JSON.stringify(snapshot)),
        cipher.final(),
      ]);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomBytes(32).toString("base64url")}.tmp`;
      writeFileSync(
        temporary,
        Buffer.concat([iv, cipher.getAuthTag(), encrypted]),
        { mode: 0o600, flag: "wx" },
      );
      renameSync(temporary, path);
    },
  };
}
