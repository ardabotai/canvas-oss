import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InvalidGrantError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import {
  encryptedFilePersistence,
  ExpiringMap,
  OAuthState,
  type OAuthSnapshot,
  type OAuthStatePersistence,
} from "../control/oauth-store.ts";

const origin = "https://canvas.example";
const secret = "k".repeat(32);

describe("ExpiringMap", () => {
  let time = 1000;
  const now = () => time;
  beforeEach(() => {
    time = 1000;
  });

  it("returns live entries by reference and expires them on access", () => {
    const map = new ExpiringMap<{ used: boolean }>(now);
    map.put("a", { used: false }, 100);
    map.get("a").used = true;
    expect(map.get("a")).toEqual({ used: true, expires: 1100 });
    time = 1100;
    expect(() => map.get("a")).toThrow(InvalidGrantError);
    expect(map.peek("a")).toBeUndefined();
  });

  it("throws for unknown keys", () => {
    expect(() => new ExpiringMap(now).get("missing")).toThrow(
      "Authorization expired",
    );
  });

  it("enforces capacity after pruning expired entries", () => {
    const map = new ExpiringMap<object>(now, 2);
    map.put("a", {}, 10);
    map.put("b", {}, 1000);
    expect(() => map.put("c", {}, 1000)).toThrow("capacity");
    time += 10;
    map.put("c", {}, 1000);
    expect(map.size).toBe(2);
    expect(map.peek("a")).toBeUndefined();
  });

  it("restores only unexpired entries", () => {
    const map = new ExpiringMap<object>(now);
    map.restore([
      ["live", { expires: 1001 }],
      ["dead", { expires: 1000 }],
    ]);
    expect(map.entries().map(([k]) => k)).toEqual(["live"]);
  });
});

describe("OAuthState", () => {
  function recording() {
    const saved: OAuthSnapshot[] = [];
    let initial: OAuthSnapshot | undefined;
    const persistence: OAuthStatePersistence = {
      load: () => initial,
      save: (s) => void saved.push(structuredClone(s)),
    };
    return {
      persistence,
      saved,
      seed: (s: OAuthSnapshot) => (initial = s),
    };
  }

  it("never snapshots pending consent transactions", () => {
    const store = recording();
    const state = new OAuthState(() => 0, store.persistence);
    state.pending.put("p", {} as never, 10);
    state.codes.put(
      "c",
      { clientID: "x", controlToken: "t", challenge: "h", redirectUri: "r" },
      10,
    );
    state.save();
    expect(store.saved[0]).toEqual({
      version: 1,
      clients: [],
      codes: [
        [
          "c",
          {
            clientID: "x",
            controlToken: "t",
            challenge: "h",
            redirectUri: "r",
            expires: 10,
          },
        ],
      ],
      tokens: [],
      refresh: [],
    });
  });

  it("revokes a whole token family and persists the result", () => {
    const store = recording();
    const state = new OAuthState(() => 0, store.persistence);
    const grant = { clientID: "x", controlToken: "t" };
    state.tokens.put("a1", { ...grant, family: "A" }, 10);
    state.tokens.put("b1", { ...grant, family: "B" }, 10);
    state.refresh.put("a2", { ...grant, family: "A", used: false }, 10);
    state.revokeFamily("A");
    expect(state.tokens.entries().map(([k]) => k)).toEqual(["b1"]);
    expect(state.refresh.size).toBe(0);
    expect(store.saved.at(-1)!.tokens).toHaveLength(1);
  });

  it("loads a snapshot through the persistence port", () => {
    const store = recording();
    store.seed({
      version: 1,
      clients: [],
      codes: [],
      tokens: [
        ["live", { clientID: "x", controlToken: "t", family: "f", expires: 5 }],
        ["old", { clientID: "x", controlToken: "t", family: "f", expires: 1 }],
      ],
      refresh: [],
    });
    const state = new OAuthState(() => 2, store.persistence);
    expect(state.tokens.get("live").controlToken).toBe("t");
    expect(state.tokens.peek("old")).toBeUndefined();
  });
});

describe("encryptedFilePersistence", () => {
  let dir: string;
  let path: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "nova-oauth-store-"));
    path = join(dir, "nested", "state");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const snapshot: OAuthSnapshot = {
    version: 1,
    clients: [],
    codes: [],
    tokens: [
      [
        "hash",
        {
          clientID: "c",
          controlToken: "private-screen-credential",
          family: "f",
          expires: 99,
        },
      ],
    ],
    refresh: [],
  };

  it("requires a strong secret", () => {
    for (const weak of [undefined, "short"])
      expect(() =>
        encryptedFilePersistence({ path, secret: weak, origin }),
      ).toThrow("strong service secret");
  });

  it("returns nothing when no snapshot exists", () => {
    expect(
      encryptedFilePersistence({ path, secret, origin }).load(),
    ).toBeUndefined();
  });

  it("round-trips atomically with private permissions and no plaintext", async () => {
    const store = encryptedFilePersistence({ path, secret, origin });
    store.save(snapshot);
    store.save(snapshot);
    expect(store.load()).toEqual(snapshot);
    const bytes = await readFile(path);
    expect(bytes.toString("latin1")).not.toContain("private-screen-credential");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "nested"))).mode & 0o777).toBe(0o700);
    expect(await readdir(join(dir, "nested"))).toEqual(["state"]);
  });

  it.each([
    ["another secret", { secret: "z".repeat(32), origin }],
    ["another origin", { secret, origin: "https://other.example" }],
  ])("refuses a snapshot bound to %s", (_, binding) => {
    encryptedFilePersistence({ path, secret, origin }).save(snapshot);
    expect(() => encryptedFilePersistence({ path, ...binding }).load()).toThrow(
      "Cannot load OAuth state safely.",
    );
  });

  it("refuses tampered ciphertext", async () => {
    encryptedFilePersistence({ path, secret, origin }).save(snapshot);
    const bytes = await readFile(path);
    bytes[bytes.length - 1] ^= 1;
    await writeFile(path, bytes);
    expect(() =>
      encryptedFilePersistence({ path, secret, origin }).load(),
    ).toThrow("safely");
  });

  // Written with the exact algorithm of the pre-TypeScript oauth.mjs so
  // grants persisted by the running production build keep loading.
  function legacyWrite(data: unknown) {
    const key = createHash("sha256")
      .update(`${secret}:nova-oauth:${origin}`)
      .digest();
    const iv = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(data)),
      cipher.final(),
    ]);
    return writeFile(path, Buffer.concat([iv, cipher.getAuthTag(), encrypted]));
  }

  it("loads snapshots written by the legacy JavaScript implementation", async () => {
    await mkdir(join(dir, "nested"));
    await legacyWrite(snapshot);
    expect(encryptedFilePersistence({ path, secret, origin }).load()).toEqual(
      snapshot,
    );
  });

  it.each([
    ["unsupported version", { ...snapshot, version: 2 }],
    ["missing store", { version: 1, clients: [], codes: [], tokens: [] }],
    ["non-object payload", null],
  ])("refuses a %s", async (_, data) => {
    await mkdir(join(dir, "nested"));
    await legacyWrite(data);
    expect(() =>
      encryptedFilePersistence({ path, secret, origin }).load(),
    ).toThrow("safely");
  });
});
