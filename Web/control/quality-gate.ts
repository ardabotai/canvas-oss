// Deterministic publish gate. screenshot_draft records the isolated worker's
// lint for an exact (credential, draftID, version); publish_draft consults it
// (linting on demand when no screenshot was taken) and refuses error-level
// findings unless the agent states an overrideReason, which the receipt keeps.
import { createHash } from "node:crypto";
import type { Clock } from "./contracts.ts";

export interface LintFinding {
  code: string;
  severity: "error" | "warning" | (string & {});
  message?: string;
  [detail: string]: unknown;
}

/** Lint report produced by the preview worker. Shape is worker-owned; read defensively. */
export interface Lint {
  version?: number;
  passed?: boolean;
  errors?: number;
  warnings?: number;
  findings?: LintFinding[];
  [detail: string]: unknown;
}

export interface QualityReceipt {
  checked: boolean;
  lintVersion?: number;
  errors?: number;
  warnings?: number;
  overridden?: true;
  overrideReason?: string;
}

export type GateDecision =
  | { allowed: true; quality: QualityReceipt }
  | {
      allowed: false;
      error: {
        code: "quality_gate_failed";
        message: string;
        findings: LintFinding[];
        warnings: number;
      };
    };

export interface QualityStore {
  record(token: string, draftID: string, version: number, lint: unknown): void;
  get(token: string, draftID: string, version: number): Lint | undefined;
  readonly size: number;
}

const MAX_ENTRIES = 512;
const TTL_MS = 20 * 60_000; // Drafts expire after 15 minutes.

export function qualityStore({
  max = MAX_ENTRIES,
  ttlMs = TTL_MS,
  now = Date.now,
}: { max?: number; ttlMs?: number; now?: Clock } = {}): QualityStore {
  // Insertion-ordered, so the first key is the least recently recorded.
  const entries = new Map<string, { lint: Lint; at: number }>();
  // Never keep raw bearer credentials as map keys.
  const key = (token: string, draftID: string, version: number) =>
    `${createHash("sha256").update(String(token)).digest("base64url")}:${draftID}:${version}`;
  return {
    record(token, draftID, version, lint) {
      if (!lint || typeof lint !== "object") return;
      const k = key(token, draftID, version);
      entries.delete(k);
      entries.set(k, { lint: lint as Lint, at: now() });
      while (entries.size > max) entries.delete(entries.keys().next().value!);
    },
    get(token, draftID, version) {
      const k = key(token, draftID, version);
      const entry = entries.get(k);
      if (!entry) return undefined;
      if (now() - entry.at > ttlMs) {
        entries.delete(k);
        return undefined;
      }
      return entry.lint;
    },
    get size() {
      return entries.size;
    },
  };
}

const blockingOf = (lint: Lint | undefined): LintFinding[] =>
  (Array.isArray(lint?.findings) ? lint.findings : []).filter(
    (finding) => finding?.severity === "error",
  );

// `lint` undefined means the gate could not check (worker unavailable).
export function gateDecision(
  lint: Lint | undefined,
  overrideReason?: string,
): GateDecision {
  if (!lint) return { allowed: true, quality: { checked: false } };
  const blocking = blockingOf(lint);
  const quality: QualityReceipt = {
    checked: true,
    lintVersion: lint.version,
    errors: blocking.length,
    warnings: Number(lint.warnings) || 0,
  };
  if (blocking.length && !overrideReason)
    return {
      allowed: false,
      error: {
        code: "quality_gate_failed",
        message:
          "The isolated render of this draft version failed deterministic TV-distance checks. Fix the findings with update_draft and screenshot_draft again, or publish with overrideReason explaining why each finding is acceptable.",
        findings: blocking.slice(0, 12),
        warnings: quality.warnings!,
      },
    };
  return {
    allowed: true,
    quality: blocking.length
      ? { ...quality, overridden: true, overrideReason }
      : quality,
  };
}

// The worker refused to render the draft at all: a blocking finding.
export const renderFailedLint: Readonly<Lint> = Object.freeze({
  version: 1,
  passed: false,
  errors: 1,
  warnings: 0,
  findings: [
    {
      code: "isolated_render_failed",
      severity: "error",
      message:
        "The draft did not paint in the isolated renderer (exception, timeout or blank). Inspect get_console and the private preview.",
    },
  ],
});
