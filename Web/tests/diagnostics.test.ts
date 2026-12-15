import { describe, it, expect } from "vitest";
import vm from "node:vm";
import { Diagnostics, diagnosticScript } from "../lib/diagnostics";
import { parseCommand, mutates } from "../control/commands.mjs";
describe("component diagnostics", () => {
  it("bounds history and messages, filters components and reports eviction", () => {
    const log = new Diagnostics();
    for (let i = 0; i < 205; i++)
      log.add(i % 2 ? "a" : "b", 2, "error", "x".repeat(3000));
    const result = log.read(0, "a");
    expect(result.truncated).toBe(true);
    expect(
      result.entries.every(
        (e) => e.componentID === "a" && e.message.length === 2000,
      ),
    ).toBe(true);
    expect(log.read(205).entries).toEqual([]);
  });
  it("captures logs, errors and rejection events without replacing normal console output", () => {
    const messages: any[] = [];
    const printed: any[] = [];
    const handlers: any = {};
    const context = {
      console: Object.fromEntries(
        ["log", "info", "warn", "error", "debug"].map((level) => [
          level,
          (...args: any[]) => printed.push(args),
        ]),
      ),
      parent: { postMessage: (m: any) => messages.push(m) },
      setInterval: () => 0,
      addEventListener: (name: string, fn: any) => (handlers[name] = fn),
    };
    vm.runInNewContext(diagnosticScript, context);
    context.console.warn("hello");
    handlers.error({ message: "boom" });
    handlers.unhandledrejection({ reason: "rejected" });
    expect(messages.map((m) => m.message.payload.message)).toEqual([
      "hello",
      "boom",
      "rejected",
    ]);
    expect(printed).toEqual([["hello"]]);
    for (let i = 0; i < 100; i++) context.console.log("spam");
    expect(messages).toHaveLength(20);
  });
  it("exposes a read-only command with validated cursors", () => {
    expect(mutates("get_console")).toBe(false);
    expect(parseCommand("get_console", {})).toEqual({});
    expect(() => parseCommand("get_console", { after: -1 })).toThrow();
  });
});
