import { describe, expect, it } from "vitest";
import { recoverWorkspace, recoveryMetadata } from "../lib/recovery";

const component = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "approved",
  format: "html",
  source: "<p>approved</p>",
  data: { temperature: 12 },
  state: { selectedDay: 2 },
  stateRevision: 7,
  version: 3,
};
const saved = {
  version: 2,
  revision: 12,
  focusedID: component.id,
  components: [component],
  savedAt: 1234,
};
describe("committed workspace recovery", () => {
  it("retains approved source, data, component state and revisions after a restart", () => {
    const recovery = recoverWorkspace(JSON.stringify(saved));
    expect(recovery.status).toBe("restored");
    expect(recovery.workspace).toEqual(saved);
  });
  it("fails closed for corruption, incompatible versions, candidates and oversized records", () => {
    for (const value of [
      "{",
      JSON.stringify({ ...saved, version: 99 }),
      JSON.stringify({ ...saved, draft: component }),
      JSON.stringify({ ...saved, components: [{ ...component, version: -1 }] }),
      " ".repeat(10 * 1024 * 1024 + 1),
    ]) {
      const recovery = recoverWorkspace(value);
      expect(recovery.status).toBe("unavailable");
      expect(recovery.workspace.components).toEqual([]);
    }
    expect(recoverWorkspace(null).status).toBe("empty");
  });
  it("does not infer data freshness from reconnecting, saved state, data.now or paint", () => {
    const { workspace } = recoverWorkspace(JSON.stringify(saved));
    const restored = new Map([[component.id, component.version]]);
    const metadata = recoveryMetadata(workspace, restored, saved.savedAt);
    expect(metadata).toEqual({
      status: "restored",
      savedAt: 1234,
      dataFreshness: "unknown",
    });
    const updated = {
      ...workspace,
      savedAt: 9999,
      revision: 13,
      components: workspace.components.map((c) => ({
        ...c,
        state: { selectedDay: 4 },
        data: { now: 9999 },
      })),
    };
    expect(recoveryMetadata(updated, restored, saved.savedAt)).toEqual(
      metadata,
    );
    expect(
      recoveryMetadata(
        {
          ...updated,
          components: updated.components.map((c) => ({
            ...c,
            version: c.version + 1,
          })),
        },
        restored,
        saved.savedAt,
      ).status,
    ).toBe("current");
  });
});
