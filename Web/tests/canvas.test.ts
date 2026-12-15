import { expect, it } from "vitest";
import {
  emptyWorkspace,
  parseWorkspace,
  replaceComponent,
  applyComponentData,
  type Component,
} from "../lib/canvas";
import { commands } from "../control/commands.mjs";
const component = (title: string): Component => ({
  id: crypto.randomUUID(),
  title,
  source: "<h1>Hello</h1>",
  format: "html",
  state: {},
  stateRevision: 0,
  data: {},
  version: 1,
});
it("inserts right of focus and replaces without closing neighbors", () => {
  let w = emptyWorkspace();
  const a = component("a"),
    b = component("b"),
    c = component("c");
  w = replaceComponent(w, a);
  w = replaceComponent(w, b);
  w = { ...w, focusedID: a.id };
  w = replaceComponent(w, c);
  expect(w.components.map((c) => c.title)).toEqual(["a", "c", "b"]);
  w = replaceComponent(w, { ...c, title: "edited" }, c.id);
  expect(w.components.map((c) => c.title)).toEqual(["a", "edited", "b"]);
});
it("shallow-merges live observations without dropping sibling keys", () => {
  expect(
    applyComponentData(
      { location: "Boston", temps: [50] },
      { temps: [50, 54], observedAt: "2026-10-02T18:00:00Z" },
      true,
    ),
  ).toEqual({
    location: "Boston",
    temps: [50, 54],
    observedAt: "2026-10-02T18:00:00Z",
  });
  expect(applyComponentData({ a: 1 }, { b: 2 })).toEqual({ b: 2 });
  expect(() =>
    applyComponentData({ keep: true }, { blob: "x".repeat(32000) }, true),
  ).toThrow(/bounded JSON object/);
});
it("accepts set_component_data merge without extra keys", () => {
  expect(
    commands.set_component_data.schema.safeParse({
      operationID: "one",
      expectedRevision: 0,
      componentID: "id",
      merge: true,
      data: { temperature: 54, temps: [50, 54] },
    }).success,
  ).toBe(true);
  expect(
    commands.set_component_data.schema.safeParse({
      operationID: "one",
      expectedRevision: 0,
      componentID: "id",
      data: { temperature: 54 },
      patch: { temperature: 54 },
    }).success,
  ).toBe(false);
});
it("rejects malformed imports, prototype keys and duplicate component IDs", () => {
  const c = component("x");
  expect(() =>
    parseWorkspace({
      version: 2,
      revision: 0,
      focusedID: c.id,
      components: [c, c],
    }),
  ).toThrow();
  expect(() =>
    parseWorkspace({
      version: 2,
      revision: 0,
      focusedID: c.id,
      components: [{ ...c, state: JSON.parse('{"__proto__":{}}') }],
    }),
  ).toThrow();
});
