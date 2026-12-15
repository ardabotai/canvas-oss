// Synthetic local identity adapter. Never provision real accounts with this module.
import { randomBytes, scryptSync } from "node:crypto";
import { equal, fault } from "./session.mjs";
export class FixtureOwnerAuth {
  #salt = randomBytes(16);
  #digest;
  #grant;
  #expires = 0;
  #failures = 0;
  #blockedUntil = 0;
  constructor({ user, password, now = Date.now, ttlMs = 300000 }) {
    if (
      !user ||
      typeof password !== "string" ||
      password.length < 16 ||
      !Number.isFinite(ttlMs) ||
      ttlMs <= 0 ||
      ttlMs > 3600000
    )
      throw fault("fixture_identity_required");
    this.kind = "synthetic-fixture";
    this.user = user;
    this.now = now;
    this.ttlMs = ttlMs;
    this.#digest = scryptSync(password, this.#salt, 32).toString("hex");
  }
  login(user, password) {
    if (this.now() < this.#blockedUntil) throw fault("owner_login_failed");
    if (
      typeof password !== "string" ||
      password.length > 1024 ||
      typeof user !== "string"
    )
      throw fault("owner_login_failed");
    const match = equal(
      scryptSync(password, this.#salt, 32).toString("hex"),
      this.#digest,
    );
    if (!match || !equal(user, this.user)) {
      if (++this.#failures >= 5) {
        this.#blockedUntil = this.now() + 30000;
        this.#failures = 0;
      }
      throw fault("owner_login_failed");
    }
    this.#failures = 0;
    this.#grant = randomBytes(32).toString("base64url");
    this.#expires = this.now() + this.ttlMs;
    return this.#grant;
  }
  valid(grant) {
    return this.now() < this.#expires && equal(grant, this.#grant);
  }
  expired() {
    return Boolean(this.#grant) && this.now() >= this.#expires;
  }
  revoke() {
    this.#grant = undefined;
    this.#expires = 0;
  }
}
