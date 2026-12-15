import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { codedError, type Clock } from "./contracts.ts";

/** Decrypted capability: read exactly one draft version until `expiresAt`. */
export interface PreviewGrant {
  controlToken: string;
  draftID: string;
  version: number;
  expiresAt: number;
}

export type DraftRef = Pick<PreviewGrant, "draftID" | "version" | "expiresAt">;

export interface PreviewGrants {
  /** Seals an opaque base64url token for one draft version (max 15 minutes). */
  issue(controlToken: string, draft: DraftRef): string;
  /** Opens a token; throws `preview_expired` for any invalid or stale token. */
  read(token: string | undefined): PreviewGrant;
}

export interface PreviewGrantOptions {
  secret?: string | Buffer;
  origin?: string;
  now?: Clock;
}

const CONTEXT = "nova-draft-preview-v1";
const MAX_LIFETIME = 900000;
const TOKEN = /^[A-Za-z0-9_-]{60,2048}$/;

// This capability can only read one draft version. The full control credential
// is encrypted server-side and never delivered to the preview page or frame.
export function previewGrants({
  secret = process.env.NOVA_CONTROL_SECRET || randomBytes(32),
  origin = "",
  now = Date.now,
}: PreviewGrantOptions = {}): PreviewGrants {
  const key = createHash("sha256").update(secret).update(CONTEXT).digest();
  const aad = Buffer.from(`${CONTEXT}:${origin}`);
  return {
    issue(controlToken, draft) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aad);
      const payload = JSON.stringify({
        controlToken,
        draftID: draft.draftID,
        version: draft.version,
        expiresAt: Math.min(draft.expiresAt, now() + MAX_LIFETIME),
      } satisfies PreviewGrant);
      const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString(
        "base64url",
      );
    },
    read(token) {
      try {
        if (!token || !TOKEN.test(token)) throw Error();
        const bytes = Buffer.from(token, "base64url");
        const decipher = createDecipheriv(
          "aes-256-gcm",
          key,
          bytes.subarray(0, 12),
        );
        decipher.setAAD(aad);
        decipher.setAuthTag(bytes.subarray(12, 28));
        const value = JSON.parse(
          Buffer.concat([
            decipher.update(bytes.subarray(28)),
            decipher.final(),
          ]).toString(),
        ) as Partial<PreviewGrant> | null;
        if (
          typeof value?.controlToken !== "string" ||
          typeof value.draftID !== "string" ||
          !Number.isInteger(value.version) ||
          !Number.isFinite(value.expiresAt) ||
          value.expiresAt! <= now()
        )
          throw Error();
        return value as PreviewGrant;
      } catch {
        throw codedError(
          "preview_expired",
          "Preview access is invalid or expired. Read the draft for a current preview link.",
        );
      }
    },
  };
}
