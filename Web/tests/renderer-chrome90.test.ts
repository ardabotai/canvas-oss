import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { expect, it } from "vitest";
import {
  CHROME90_RUNTIME_POLYFILL_BODY,
  CHROME90_RUNTIME_POLYFILLS,
} from "../lib/chrome90-polyfills.mjs";
import { CAST_RECEIVER_HEAD } from "../lib/cast-receiver-boot";
import {
  CHROME90_CAST_UA,
  CHROME90_RENDERER_SCRIPT_SRC,
  MODERN_RENDERER_SCRIPT_SRC,
  needsUnsafeEvalForWasm,
  rendererFrameCsp,
  rendererFrameHTML,
  rendererScriptSrc,
} from "../lib/renderer-frame-csp";

const framePath = fileURLToPath(
  new URL("../public/renderer/frame.js", import.meta.url),
);
const buildScript = readFileSync(
  fileURLToPath(new URL("../script/build-renderer.mjs", import.meta.url)),
  "utf8",
);
const componentFrame = readFileSync(
  fileURLToPath(new URL("../components/ComponentFrame.tsx", import.meta.url)),
  "utf8",
);
const nextConfig = readFileSync(
  fileURLToPath(new URL("../next.config.mjs", import.meta.url)),
  "utf8",
);

it("builds the Cast iframe renderer for Chrome 90, not es2022", () => {
  expect(buildScript).toContain('target: "chrome90"');
  expect(buildScript).not.toMatch(/target:\s*"es2022"/);
  expect(buildScript).toContain("CHROME90_RUNTIME_POLYFILLS");
});

it("emits frame.js that Chrome 90 can parse and that compiles artifacts for Ultra", () => {
  const frame = readFileSync(framePath, "utf8");
  expect(frame.startsWith(CHROME90_RUNTIME_POLYFILLS)).toBe(true);
  expect(frame).toContain("OrderedDict");
  expect(frame).not.toMatch(/static\s*\{/);
  expect(frame).toContain('target:"chrome90"');
  expect(frame).not.toContain('target:"safari18"');
  expect(frame).toContain("crypto.randomUUID");
  expect(frame).toContain("structuredClone");
});

it("keeps Chrome 90 polyfills ES2015-safe and shared with /cast boot", () => {
  expect(CAST_RECEIVER_HEAD).toContain(CHROME90_RUNTIME_POLYFILL_BODY);
  for (const script of [
    CHROME90_RUNTIME_POLYFILL_BODY,
    CHROME90_RUNTIME_POLYFILLS,
  ]) {
    expect(script).not.toMatch(/\?\./);
    expect(script).not.toMatch(/\?\?/);
  }
});

it("scopes Chrome 90 WASM eval to the opaque renderer iframe, not the parent page", () => {
  expect(needsUnsafeEvalForWasm(CHROME90_CAST_UA)).toBe(true);
  expect(rendererScriptSrc(CHROME90_CAST_UA)).toBe(
    CHROME90_RENDERER_SCRIPT_SRC,
  );
  expect(rendererScriptSrc(CHROME90_CAST_UA)).toContain("'unsafe-eval'");
  expect(rendererScriptSrc(CHROME90_CAST_UA)).not.toContain(
    "'wasm-unsafe-eval'",
  );
  expect(
    rendererScriptSrc(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    ),
  ).toBe(MODERN_RENDERER_SCRIPT_SRC);
  expect(
    rendererScriptSrc(
      "Mozilla/5.0 (X11; Linux x86_64; rv:90.0) Gecko/20100101 Firefox/90.0",
    ),
  ).toContain("'unsafe-eval'");
  expect(rendererFrameCsp(CHROME90_CAST_UA)).toContain("'unsafe-eval'");
  expect(rendererFrameCsp(CHROME90_CAST_UA)).not.toContain(
    "'wasm-unsafe-eval'",
  );
  expect(
    rendererFrameHTML({
      js: "window.ready=1",
      css: "",
      tokens: "",
      diagnosticScript: "",
      userAgent: CHROME90_CAST_UA,
    }),
  ).toContain(CHROME90_RENDERER_SCRIPT_SRC);
  expect(componentFrame).toContain("rendererFrameHTML");
  expect(componentFrame).not.toContain("'wasm-unsafe-eval'");
  expect(nextConfig).not.toContain("unsafe-eval");
  expect(nextConfig).not.toContain("wasm-unsafe-eval");
});

function chrome90AbortHarness() {
  const listeners = new Map<any, Array<(event: { target: any }) => void>>();
  function FakeAbortSignal(this: any) {
    this.aborted = false;
  }
  FakeAbortSignal.prototype.addEventListener = function (
    type: string,
    fn: (event: { target: any }) => void,
  ) {
    if (type !== "abort") return;
    const list = listeners.get(this) || [];
    list.push(fn);
    listeners.set(this, list);
  };
  FakeAbortSignal.prototype.removeEventListener = function (
    type: string,
    fn: (event: { target: any }) => void,
  ) {
    listeners.set(
      this,
      (listeners.get(this) || []).filter((listener) => listener !== fn),
    );
  };
  function FakeAbortController(this: any) {
    this.signal = new (FakeAbortSignal as any)();
  }
  // Chrome 90 abort() ignores the reason argument and has no signal.reason.
  FakeAbortController.prototype.abort = function () {
    if (this.signal.aborted) return;
    this.signal.aborted = true;
    for (const listener of (listeners.get(this.signal) || []).slice())
      listener({ target: this.signal });
  };
  const context: any = {
    crypto: {
      getRandomValues(bytes: Uint8Array) {
        return bytes.fill(7);
      },
    },
    window: undefined,
    AbortSignal: FakeAbortSignal,
    AbortController: FakeAbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    Uint8Array,
    Math,
    Error,
    JSON,
    Object,
    Array,
    Date,
    Map,
    Set,
    RegExp,
    ArrayBuffer,
    DataView,
  };
  context.window = context;
  vm.runInNewContext(CHROME90_RUNTIME_POLYFILLS, context);
  return { context, FakeAbortController, FakeAbortSignal };
}

it("installs iframe runtime APIs without a /cast path check", () => {
  const { context, FakeAbortController, FakeAbortSignal } =
    chrome90AbortHarness();
  expect(typeof context.crypto.randomUUID).toBe("function");
  expect(context.crypto.randomUUID()).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(context.structuredClone({ a: 1 })).toEqual({ a: 1 });
  const stamped = new Date("2020-01-02T03:04:05.000Z");
  const clonedDate = context.structuredClone(stamped);
  expect(clonedDate).toBeInstanceOf(Date);
  expect(clonedDate.getTime()).toBe(stamped.getTime());
  expect(clonedDate).not.toBe(stamped);
  const clonedMap = context.structuredClone(new Map([["k", 1]]));
  expect(clonedMap).toBeInstanceOf(Map);
  expect(clonedMap.get("k")).toBe(1);
  const clonedSet = context.structuredClone(new Set(["a"]));
  expect(clonedSet).toBeInstanceOf(Set);
  expect(clonedSet.has("a")).toBe(true);
  const live = new (FakeAbortController as any)();
  expect(() => live.signal.throwIfAborted()).not.toThrow();
  live.abort(new Error("stopped"));
  expect(() => live.signal.throwIfAborted()).toThrow("stopped");
  const combined = (FakeAbortSignal as any).any([
    new (FakeAbortController as any)().signal,
    live.signal,
  ]);
  expect(combined.aborted).toBe(true);
  expect(() => combined.throwIfAborted()).toThrow("stopped");
});
