import { describe, expect, it } from "vitest";
import { commands, parseCommand } from "../control/commands.mjs";
import { componentSchema, emptyWorkspace, type Component } from "../lib/canvas";
import { draftSummary, type Draft } from "../lib/drafts";
import {
  componentAsSlot,
  putSlot,
  seedSlots,
  setSlotData,
  slotAsComponent,
  slotSummaries,
} from "../lib/slots";

const parent = (): Component => ({
  id: "11111111-1111-4111-8111-111111111111",
  title: "Boston weather",
  format: "react",
  source: "export default function Board(){return null}",
  state: {},
  stateRevision: 0,
  data: { location: "Boston" },
  version: 1,
});

const slotSource =
  "export default function Chart({data}){return <div>{data.label||'chart'}</div>}";

describe("nested slots schema", () => {
  it("accepts a parent board with named nested slots", () => {
    const board = putSlot(parent(), "chart", {
      id: "22222222-2222-4222-8222-222222222222",
      title: "Hourly chart",
      format: "react",
      source: slotSource,
      data: { temps: [70, 71] },
      version: 1,
    });
    expect(componentSchema.parse(board).slots?.chart?.id).toBe(
      "22222222-2222-4222-8222-222222222222",
    );
    expect(slotSummaries(board)?.[0]).toMatchObject({
      name: "chart",
      componentID: "22222222-2222-4222-8222-222222222222",
    });
  });

  it("rejects more than 8 slots", () => {
    let board = parent();
    for (let i = 0; i < 8; i++) {
      board = putSlot(board, `s${i}`, {
        id: crypto.randomUUID(),
        title: `S${i}`,
        format: "html",
        source: "<h1>x</h1>",
        data: {},
        version: 1,
      });
    }
    expect(() =>
      putSlot(board, "extra", {
        id: crypto.randomUUID(),
        title: "Extra",
        format: "html",
        source: "<h1>x</h1>",
        data: {},
        version: 1,
      }),
    ).toThrow(/At most 8/);
  });
});

describe("set_component_data slot", () => {
  it("accepts optional slot in the command schema", () => {
    const ok = commands.set_component_data.schema.safeParse({
      operationID: "d1",
      expectedRevision: 1,
      componentID: "11111111-1111-4111-8111-111111111111",
      slot: "moon",
      merge: true,
      data: { moonPhase: 0.5 },
    });
    expect(ok.success).toBe(true);
    const bad = commands.set_component_data.schema.safeParse({
      operationID: "d1",
      expectedRevision: 1,
      componentID: "11111111-1111-4111-8111-111111111111",
      slot: "Bad Slot",
      data: {},
    });
    expect(bad.success).toBe(false);
  });

  it("updates only the nested slot data", () => {
    const board = putSlot(parent(), "moon", {
      id: "33333333-3333-4333-8333-333333333333",
      title: "Moon",
      format: "react",
      source: slotSource,
      data: { moonPhase: 0 },
      version: 1,
    });
    const next = setSlotData(board, "moon", { moonPhase: 0.5 }, true);
    expect(next.data).toEqual(board.data);
    expect(next.source).toBe(board.source);
    expect(next.slots?.moon.data).toEqual({ moonPhase: 0.5 });
  });
});

describe("prepare_draft slot", () => {
  it("requires update + parent componentID when slot is set", () => {
    const missingParent = commands.prepare_draft.schema.safeParse({
      operationID: "p1",
      expectedRevision: 0,
      action: "create",
      slot: "chart",
      title: "Hourly",
      format: "react",
      source: slotSource,
    });
    expect(missingParent.success).toBe(false);
    const ok = commands.prepare_draft.schema.safeParse({
      operationID: "p1",
      expectedRevision: 0,
      action: "update",
      componentID: "11111111-1111-4111-8111-111111111111",
      slot: "chart",
      title: "Hourly",
      format: "react",
      source: slotSource,
    });
    expect(ok.success).toBe(true);
  });

  it("marks draft summaries as slot-scoped preview", () => {
    const draft: Draft = {
      draftID: "44444444-4444-4444-8444-444444444444",
      version: 1,
      expiresAt: Date.now() + 60_000,
      action: "update",
      componentID: "11111111-1111-4111-8111-111111111111",
      slot: "chart",
      baseRevision: 1,
      component: slotAsComponent({
        id: "22222222-2222-4222-8222-222222222222",
        title: "Hourly chart",
        format: "react",
        source: slotSource,
        data: {},
        version: 2,
      }),
      display: {
        container: { width: 1920, height: 1080 },
        viewport: { width: 1920, height: 1080 },
        screen: { width: 1920, height: 1080 },
        devicePixelRatio: 1,
        suggestedBackingStore: { width: 1920, height: 1080 },
        physicalDpi: null,
      } as Draft["display"],
    };
    const summary = draftSummary(draft);
    expect(summary?.previewScope).toBe("slot");
    expect(summary?.slot).toBe("chart");
    expect(summary?.title).toBe("Hourly chart");
  });

  it("round-trips slot component for isolated preview publish", () => {
    const nested = {
      id: "22222222-2222-4222-8222-222222222222",
      title: "Hourly chart",
      format: "react" as const,
      source: slotSource,
      data: { temps: [1, 2] },
      version: 3,
    };
    const asComponent = slotAsComponent(nested);
    expect(asComponent.slots).toBeUndefined();
    expect(componentAsSlot(asComponent)).toEqual(nested);
    const published = putSlot(parent(), "chart", componentAsSlot(asComponent));
    expect(published.source).toBe(parent().source);
    expect(published.slots?.chart.version).toBe(3);
  });
});

describe("agent-authored nested slots", () => {
  it("seeds missing declared slots without rewriting parent source", () => {
    const seeded = seedSlots(parent(), [
      {
        name: "icon",
        title: "Condition icon",
        format: "react",
        source: slotSource,
      },
    ]);
    expect(seeded.source).toBe(parent().source);
    expect(seeded.slots?.icon.title).toBe("Condition icon");
    const again = seedSlots(seeded, [
      {
        name: "icon",
        title: "Should keep",
        format: "react",
        source: "export default function X(){return null}",
      },
    ]);
    expect(again.slots?.icon.title).toBe("Condition icon");
  });
});

describe("workspace still loads without slots", () => {
  it("parses empty workspace", () => {
    expect(emptyWorkspace().components).toEqual([]);
  });

  it("parseCommand still accepts legacy set_component_data", () => {
    expect(() =>
      parseCommand("set_component_data", {
        operationID: "x",
        expectedRevision: 0,
        componentID: "11111111-1111-4111-8111-111111111111",
        data: { temperature: 70 },
      }),
    ).not.toThrow();
  });
});

describe("slot layout boundary", () => {
  it("clips visible declared regions and rejects forged, duplicate and nonfinite geometry", async () => {
    const { slotPlacements } = await import("../lib/slots");
    const c = setSlotData(
      seedSlots(parent(), [
        { name: "chart", title: "Chart", format: "react", source: slotSource },
      ]),
      "chart",
      { temps: [1, 2] },
    );
    expect(
      slotPlacements(
        [
          { name: "chart", x: -10, y: 20, width: 120, height: 300 },
          { name: "chart", x: 0, y: 0, width: 10, height: 10 },
          { name: "unknown", x: 0, y: 0, width: 10, height: 10 },
        ],
        c,
        100,
        100,
      ),
    ).toEqual([{ name: "chart", x: 0, y: 20, width: 100, height: 80 }]);
    expect(
      slotPlacements(
        [{ name: "chart", x: NaN, y: 0, width: 10, height: 10 }],
        c,
        100,
        100,
      ),
    ).toEqual([]);
  });
});
