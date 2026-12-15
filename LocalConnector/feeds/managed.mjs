// Host-side lifecycle shared by JSON polling adapters and Canvas delivery.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile, chmod } from "node:fs/promises";
import { join } from "node:path";

const forbidden = new Set(["__proto__", "prototype", "constructor"]);
const sensitive =
  /(?:authorization|password|secret|token|api[_-]?key|cookie|credential)/i;
export const fail = (code) => Object.assign(new Error(code), { code });
const bounded = (value, secrets = []) => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw fail("invalid_data");
  // Compare decoded values and keys, not serialized JSON: quotes/backslashes
  // are escaped by stringify and would hide an echoed credential from a match.
  const checkSecret = (text) => {
    if (secrets.some((secret) => secret.length && text.includes(secret)))
      throw fail("unsafe_data");
  };
  function visit(v, depth = 0) {
    if (depth > 16) throw fail("invalid_data");
    if (
      v === null ||
      typeof v === "boolean" ||
      typeof v === "string" ||
      (typeof v === "number" && Number.isFinite(v))
    ) {
      checkSecret(String(v));
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) visit(x, depth + 1);
      return;
    }
    if (!v || typeof v !== "object") throw fail("invalid_data");
    for (const [k, x] of Object.entries(v)) {
      if (forbidden.has(k) || sensitive.test(k)) throw fail("unsafe_data");
      checkSecret(k);
      visit(x, depth + 1);
    }
  }
  visit(value);
  if (Buffer.byteLength(JSON.stringify(value)) > 24000)
    throw fail("data_too_large");
  return value;
};
export function pointer(value, path) {
  if (typeof path !== "string" || !path.startsWith("/") || path.length > 300)
    throw fail("invalid_projection");
  for (const part of path
    .slice(1)
    .split("/")
    .map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"))) {
    if (forbidden.has(part) || !value || !Object.hasOwn(value, part))
      throw fail("missing_field");
    value = value[part];
  }
  return value;
}
export function validateConfig(config) {
  if (
    config?.version !== 1 ||
    !Array.isArray(config.feeds) ||
    !config.feeds.length ||
    config.feeds.length > 16
  )
    throw fail("invalid_config");
  const ids = new Set(),
    targets = new Set();
  const allowed = new Set([
    "id",
    "componentID",
    "componentVersion",
    "slot",
    "slotVersion",
    "url",
    "fields",
    "headersEnv",
    "observedAt",
    "intervalMs",
    "staleAfterMs",
  ]);
  for (const f of config.feeds) {
    if (!f || Object.keys(f).some((k) => !allowed.has(k)))
      throw fail("invalid_config");
    if (!/^[a-z][a-z0-9_-]{0,47}$/.test(f.id) || ids.has(f.id))
      throw fail("invalid_feed_id");
    ids.add(f.id);
    if (
      typeof f.componentID !== "string" ||
      !/^[\w-]{1,160}$/.test(f.componentID) ||
      !Number.isInteger(f.componentVersion) ||
      f.componentVersion < 1
    )
      throw fail("invalid_target");
    if (
      f.slot !== undefined &&
      (!/^[a-z][a-z0-9_-]{0,63}$/.test(f.slot) ||
        !Number.isInteger(f.slotVersion) ||
        f.slotVersion < 1)
    )
      throw fail("invalid_target");
    const target = `${f.componentID}/${f.slot || ""}`;
    if (targets.has(target)) throw fail("duplicate_target");
    targets.add(target);
    let u;
    try {
      u = new URL(f.url);
    } catch {
      throw fail("invalid_feed_url");
    }
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.hash ||
      [...u.searchParams.keys()].some((k) => sensitive.test(k))
    )
      throw fail("invalid_feed_url");
    if (
      !Number.isInteger(f.intervalMs) ||
      f.intervalMs < 1000 ||
      f.intervalMs > 86400000 ||
      !Number.isInteger(f.staleAfterMs) ||
      f.staleAfterMs < f.intervalMs ||
      f.staleAfterMs > 604800000
    )
      throw fail("invalid_policy");
    if (
      !f.fields ||
      Array.isArray(f.fields) ||
      typeof f.fields !== "object" ||
      !Object.keys(f.fields).length ||
      Object.keys(f.fields).length > 32
    )
      throw fail("invalid_projection");
    for (const [k, p] of Object.entries(f.fields)) {
      if (
        !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(k) ||
        sensitive.test(k) ||
        forbidden.has(k) ||
        k === "now" ||
        k === "_canvasFeed" ||
        typeof p !== "string" ||
        !p.startsWith("/")
      )
        throw fail("invalid_projection");
    }
    if (f.headersEnv !== undefined) {
      if (
        !f.headersEnv ||
        Array.isArray(f.headersEnv) ||
        typeof f.headersEnv !== "object"
      )
        throw fail("invalid_credentials");
      for (const [k, v] of Object.entries(f.headersEnv))
        if (
          !/^(authorization|x-api-key|api-key)$/i.test(k) ||
          !/^[A-Z][A-Z0-9_]{0,100}$/.test(v)
        )
          throw fail("invalid_credentials");
    }
    if (
      f.observedAt !== undefined &&
      (typeof f.observedAt !== "string" || !f.observedAt.startsWith("/"))
    )
      throw fail("invalid_projection");
  }
  return structuredClone(config);
}
export async function privateJSON(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  await rename(temp, path);
  await chmod(path, 0o600);
}
export function jsonLoader(
  config,
  { fetcher = fetch, env = process.env } = {},
) {
  return async (signal) => {
    const headers = { accept: "application/json" };
    const secrets = [];
    for (const [name, key] of Object.entries(config.headersEnv || {})) {
      const value = env[key];
      if (!value || /[\r\n]/.test(value)) throw fail("credentials_unavailable");
      headers[name] = value;
      secrets.push(value, value.replace(/^Bearer\s+/i, ""));
    }
    let response;
    try {
      response = await fetcher(config.url, {
        headers,
        signal,
        redirect: "error",
      });
    } catch {
      throw fail(signal.aborted ? "cancelled" : "fetch_failed");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw fail(response.status === 429 ? "rate_limited" : "provider_error");
    }
    const chunks = [];
    let bytes = 0;
    if (!response.body) throw fail("invalid_response");
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 262144) throw fail("response_too_large");
        chunks.push(Buffer.from(value));
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    let raw;
    try {
      raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw fail("invalid_json");
    }
    const data = Object.fromEntries(
      Object.entries(config.fields).map(([k, p]) => [k, pointer(raw, p)]),
    );
    bounded(data, secrets);
    let observedAt = null;
    if (config.observedAt) {
      const value = pointer(raw, config.observedAt);
      observedAt = typeof value === "number" ? value : Date.parse(value);
      if (
        !Number.isFinite(observedAt) ||
        observedAt < 0 ||
        observedAt > Date.now() + 60000
      )
        throw fail("invalid_observation_time");
    }
    return { data, observedAt };
  };
}
const codes = new Set([
  "credentials_unavailable",
  "fetch_failed",
  "cancelled",
  "rate_limited",
  "provider_error",
  "invalid_response",
  "response_too_large",
  "invalid_json",
  "unsafe_data",
  "invalid_data",
  "data_too_large",
  "missing_field",
  "invalid_observation_time",
  "timeout",
  "target_changed",
  "delivery_failed",
  "unknown_outcome",
  "invalid_cache",
]);
const codeOf = (error) =>
  codes.has(error?.code) ? error.code : "fetch_failed";
export class ManagedFeed {
  constructor({
    config,
    load,
    publish,
    cacheDirectory,
    now = Date.now,
    random = Math.random,
    timeoutMs = 15000,
  }) {
    this.config = config;
    this.load = load;
    this.publish = publish;
    this.directory = cacheDirectory;
    this.now = now;
    this.random = random;
    this.timeoutMs = timeoutMs;
    this.fingerprint = createHash("sha256")
      .update(JSON.stringify(config))
      .digest("hex");
    this.value = null;
    this.failures = 0;
    this.nextAttemptAt = 0;
    this.error = null;
    this.delivery = "pending";
    this.deliveryError = null;
    this.stopped = false;
    this.inflight = null;
    this.deliveryFailures = 0;
    this.nextDeliveryAt = 0;
  }
  async restore() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    try {
      const raw = await readFile(
        join(this.directory, `${this.config.id}.json`),
      );
      if (raw.length > 26000) throw fail("invalid_cache");
      const c = JSON.parse(raw);
      if (
        c.schema !== 1 ||
        c.fingerprint !== this.fingerprint ||
        !Number.isFinite(c.fetchedAt) ||
        c.fetchedAt < 0 ||
        c.fetchedAt > this.now() ||
        (c.observedAt !== null &&
          (!Number.isFinite(c.observedAt) ||
            c.observedAt < 0 ||
            c.observedAt > this.now() + 60000))
      )
        throw fail("invalid_cache");
      bounded(c.data);
      this.value = {
        data: c.data,
        fetchedAt: c.fetchedAt,
        observedAt: c.observedAt,
      };
      this.restored = true;
    } catch (e) {
      if (e.code !== "ENOENT") this.error = "invalid_cache";
    }
  }
  status() {
    const now = this.now(),
      v = this.value;
    const ageMs = v ? Math.max(0, now - v.fetchedAt) : null;
    const observationFreshness =
      v?.observedAt == null
        ? "unknown"
        : now - v.observedAt >= this.config.staleAfterMs
          ? "stale"
          : "fresh";
    const stale = !!(
      this.restored ||
      this.failures ||
      ageMs >= this.config.staleAfterMs ||
      observationFreshness === "stale"
    );
    return {
      id: this.config.id,
      staleAfterMs: this.config.staleAfterMs,
      status: !v
        ? this.error
          ? "error"
          : "unknown"
        : stale
          ? "stale"
          : "fresh",
      fetchedAt: v?.fetchedAt ?? null,
      observedAt: v?.observedAt ?? null,
      observationFreshness,
      ageMs,
      failures: this.failures,
      nextAttemptAt: this.stopped ? null : this.nextAttemptAt,
      delivery: this.delivery,
      deliveryError: this.deliveryError,
      nextDeliveryAt: this.stopped ? null : this.nextDeliveryAt,
      error: this.error,
    };
  }
  // Single-flight; cancellation fences adapters even if they ignore AbortSignal.
  tick() {
    if (this.stopped) return Promise.resolve();
    if (this.inflight) return this.inflight;
    this.inflight = this.run().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }
  async run() {
    const controller = new AbortController();
    this.controller = controller;
    let timer;
    const abort = new Promise((_, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => reject(fail(this.stopped ? "cancelled" : "timeout")),
        { once: true },
      );
    });
    timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      if (this.now() >= this.nextAttemptAt) {
        try {
          const result = await Promise.race([
            this.load(controller.signal),
            abort,
          ]);
          if (this.stopped || controller.signal.aborted) return;
          bounded(result.data);
          if (
            result.observedAt != null &&
            (!Number.isFinite(result.observedAt) ||
              result.observedAt < 0 ||
              result.observedAt > this.now() + 60000)
          )
            throw fail("invalid_observation_time");
          this.value = {
            data: structuredClone(result.data),
            observedAt: result.observedAt ?? null,
            fetchedAt: this.now(),
          };
          this.restored = false;
          this.failures = 0;
          this.error = null;
          this.nextAttemptAt = this.now() + this.config.intervalMs;
          await privateJSON(join(this.directory, `${this.config.id}.json`), {
            schema: 1,
            fingerprint: this.fingerprint,
            ...this.value,
          });
        } catch (e) {
          if (this.stopped) return;
          this.failures = Math.min(30, this.failures + 1);
          this.error = codeOf(e);
          this.nextAttemptAt =
            this.now() +
            Math.min(
              3600000,
              this.config.intervalMs *
                2 ** Math.min(this.failures, 12) *
                (0.8 + Math.max(0, Math.min(1, this.random())) * 0.4),
            );
        }
      }
      if (this.stopped || controller.signal.aborted) return;
      const status = this.status();
      // Only delivery-relevant metadata triggers a write; age itself is derived by readers.
      const key = JSON.stringify([
        this.value,
        status.status,
        status.error,
        status.observationFreshness,
      ]);
      if (key === this.deliveredKey || this.now() < this.nextDeliveryAt) return;
      try {
        const { delivery, deliveryError, nextDeliveryAt, ...metadata } = status;
        const deliveryID = createHash("sha256").update(key).digest("hex");
        const payload = {
          ...(this.value?.data || {}),
          _canvasFeed: { ...metadata, deliveryID },
        };
        await Promise.race([this.publish(payload, controller.signal), abort]);
        if (!this.stopped && !controller.signal.aborted) {
          this.delivery = "delivered";
          this.deliveryError = null;
          this.deliveryFailures = 0;
          this.nextDeliveryAt = 0;
          this.deliveredKey = key;
        }
      } catch (e) {
        if (!this.stopped) {
          this.delivery = e?.code === "unknown_outcome" ? "unknown" : "error";
          this.deliveryError = codes.has(e?.code) ? e.code : "delivery_failed";
          this.deliveryFailures++;
          this.nextDeliveryAt =
            this.now() +
            Math.min(60000, 1000 * 2 ** Math.min(6, this.deliveryFailures));
        }
      }
    } finally {
      clearTimeout(timer);
      this.controller = null;
    }
  }
  async stop() {
    this.stopped = true;
    this.controller?.abort();
    await this.inflight;
  }
}
