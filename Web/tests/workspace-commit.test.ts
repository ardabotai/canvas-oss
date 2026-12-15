import { expect, it } from "vitest";
import { emptyWorkspace, type Workspace } from "../lib/canvas";
import { createWorkspaceCommitter } from "../lib/workspace-commit";

function fixture(
  host?: (workspace: Workspace) => Promise<void>,
  browserFailure = false,
) {
  let current = emptyWorkspace();
  const events: string[] = [];
  const commit = createWorkspaceCommitter({
    current: () => current,
    persistHost: () => host,
    persistBrowser: () => {
      events.push("browser");
      if (browserFailure) throw Error("quota");
    },
    publish: (w) => {
      events.push("publish");
      current = w;
    },
  });
  return {
    commit,
    events,
    current: () => current,
    next: () => ({ ...current, revision: current.revision + 1 }),
  };
}

it("waits for the durable acknowledgement before browser/live state and success", async () => {
  let acknowledge!: () => void;
  const f = fixture(
    () =>
      new Promise<void>((resolve) => {
        acknowledge = resolve;
      }),
  );
  let returned = false;
  const pending = f.commit(f.next()).then(() => {
    returned = true;
  });
  expect(f.events).toEqual([]);
  expect(f.current().revision).toBe(0);
  expect(returned).toBe(false);
  await expect(f.commit(f.next())).rejects.toMatchObject({ code: "busy" });
  acknowledge();
  await pending;
  expect(f.events).toEqual(["browser", "publish"]);
  expect(f.current().revision).toBe(1);
  expect(returned).toBe(true);
  await expect(f.commit({ ...f.current(), revision: 1 })).rejects.toMatchObject(
    { code: "conflict" },
  );
});

it("preserves the prior revision on a native failure and releases the commit gate", async () => {
  let fail = true;
  const f = fixture(async () => {
    if (fail)
      throw Object.assign(Error("checkpoint unavailable"), {
        code: "checkpoint_unavailable",
      });
  });
  await expect(f.commit(f.next())).rejects.toMatchObject({
    code: "checkpoint_unavailable",
  });
  expect(f.events).toEqual([]);
  expect(f.current().revision).toBe(0);
  fail = false;
  await f.commit(f.next());
  expect(f.current().revision).toBe(1);
});

it("retains browser-only storage failure semantics, while native ack is authoritative", async () => {
  const browser = fixture(undefined, true);
  await expect(browser.commit(browser.next())).rejects.toMatchObject({
    code: "storage_error",
  });
  expect(browser.current().revision).toBe(0);
  const native = fixture(async () => {}, true);
  await native.commit(native.next());
  expect(native.current().revision).toBe(1);
});

it("rejects drafts and invalid records before invoking the durable bridge", async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls++;
  });
  await expect(
    f.commit({ ...f.next(), draft: { source: "unapproved" } } as Workspace),
  ).rejects.toThrow();
  await expect(
    f.commit({ ...f.next(), version: 99 } as unknown as Workspace),
  ).rejects.toThrow();
  expect(calls).toBe(0);
  expect(f.events).toEqual([]);
});

it("fences subsequent saves after a lost native acknowledgement until reload", async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls++;
    throw Object.assign(Error("unknown"), { code: "recovery_unknown_outcome" });
  });
  await expect(f.commit(f.next())).rejects.toMatchObject({
    code: "recovery_unknown_outcome",
  });
  await expect(f.commit(f.next())).rejects.toMatchObject({
    code: "recovery_unknown_outcome",
  });
  expect(calls).toBe(1);
  expect(f.current().revision).toBe(0);
});
