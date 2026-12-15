// Local integration adapter for Canvas's existing owner-token boundary.
// ConnectionClient.resumeOwner must be supplied by trusted bootstrap, never by
// agent input. No new Canvas account, provider credential or service is created.
import { randomBytes, createHash } from "node:crypto";
import { equal, fault } from "./session.mjs";
const hash = (x) => createHash("sha256").update(x).digest("hex");
export class CanvasOwnerAuth {
  #ownerToken;
  #grant;
  #expires = 0;
  #generation = 0;
  constructor({
    scope,
    ownerToken,
    connectionClient,
    onRevoke,
    now = Date.now,
    ttlMs = 300000,
  }) {
    if (
      !Array.isArray(scope) ||
      scope.length !== 3 ||
      scope.some((x) => typeof x !== "string" || !x) ||
      typeof ownerToken !== "string" ||
      ownerToken.length < 32 ||
      typeof connectionClient?.resumeOwner !== "function" ||
      typeof onRevoke !== "function" ||
      !Number.isFinite(ttlMs) ||
      ttlMs <= 0 ||
      ttlMs > 3600000
    )
      throw fault("owner_binding_required");
    this.scope = Object.freeze([...scope]);
    this.user = scope[0];
    this.ttlMs = ttlMs;
    this.now = now;
    this.client = connectionClient;
    this.onRevoke = onRevoke;
    this.#ownerToken = ownerToken;
  }
  async verify() {
    let timer;
    try {
      const result = await Promise.race([
        this.client.resumeOwner(this.#ownerToken),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), 2000);
          timer.unref();
        }),
      ]);
      return result?.ok === true && result.result?.claimed === true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
  async login(user, ownerToken) {
    const generation = this.#generation;
    if (
      user !== this.user ||
      typeof ownerToken !== "string" ||
      ownerToken.length > 1024 ||
      !equal(hash(ownerToken), hash(this.#ownerToken)) ||
      !(await this.verify()) ||
      generation !== this.#generation
    )
      throw fault("owner_login_failed");
    this.#generation++;
    this.#grant = randomBytes(32).toString("base64url");
    this.#expires = this.now() + this.ttlMs;
    return this.#grant;
  }
  async valid(grant) {
    if (!equal(grant, this.#grant) || this.now() >= this.#expires) return false;
    const generation = this.#generation;
    const verified = await this.verify();
    if (generation !== this.#generation) return false;
    if (!verified) {
      this.revoke();
      this.onRevoke();
      return false;
    }
    return (
      generation === this.#generation &&
      this.now() < this.#expires &&
      equal(grant, this.#grant)
    );
  }
  async probe() {
    if (!this.#grant) return;
    await this.valid(this.#grant);
  }
  expired() {
    return Boolean(this.#grant) && this.now() >= this.#expires;
  }
  revoke() {
    this.#generation++;
    this.#grant = undefined;
    this.#expires = 0;
  }
}
