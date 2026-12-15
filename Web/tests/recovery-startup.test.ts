import { expect, it } from "vitest";
import { awaitRecovery, type RecoveryHost } from "../lib/recovery-startup";
import { emptyWorkspace } from "../lib/canvas";

it("waits for the latest native revision and tab before browser initialization", async () => {
  let ready!: () => void;
  const host: RecoveryHost = {
    __novaRecoveryCheckpointStatus: "loading",
    __novaRecoveryReady: new Promise((resolve) => {
      ready = resolve;
    }),
  };
  let initialized = false;
  const pending = awaitRecovery(host, new AbortController().signal).then(
    (result) => {
      initialized = true;
      return result;
    },
  );
  expect(initialized).toBe(false);
  host.__novaRecoveryWorkspace = { ...emptyWorkspace(), revision: 9 };
  host.__novaRecoveryTabID = "native-tab";
  host.__novaRecoveryCheckpointStatus = "restored";
  ready();
  expect(await pending).toEqual({
    workspace: host.__novaRecoveryWorkspace,
    tabID: "native-tab",
  });
  expect(initialized).toBe(true);
});

it("fails closed for a native load failure, bad checkpoint or bounded timeout", async () => {
  const signal = new AbortController().signal;
  await expect(
    awaitRecovery(
      { __novaRecoveryReady: Promise.reject(Error("private")) },
      signal,
    ),
  ).rejects.toMatchObject({ code: "recovery_unavailable" });
  for (const host of [
    {
      __novaRecoveryReady: Promise.resolve(),
      __novaRecoveryCheckpointStatus: "unavailable",
    },
    {
      __novaRecoveryReady: Promise.resolve(),
      __novaRecoveryCheckpointStatus: "restored",
      __novaRecoveryWorkspace: { version: 99 },
    },
  ])
    await expect(awaitRecovery(host, signal)).rejects.toMatchObject({
      code: "recovery_unavailable",
    });
  await expect(
    awaitRecovery({ __novaRecoveryReady: new Promise(() => {}) }, signal, 5),
  ).rejects.toMatchObject({ code: "recovery_unavailable" });
});

it("cancelled mounts cannot initialize after a late native response", async () => {
  let ready!: () => void;
  const controller = new AbortController();
  const host: RecoveryHost = {
    __novaRecoveryReady: new Promise((resolve) => {
      ready = resolve;
    }),
    __novaRecoveryCheckpointStatus: "empty",
  };
  let initialized = false;
  const pending = awaitRecovery(host, controller.signal).then(() => {
    initialized = true;
  });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: "recovery_unavailable" });
  ready();
  await Promise.resolve();
  expect(initialized).toBe(false);
});

it("preserves browser-only startup with no native bridge", async () => {
  expect(await awaitRecovery({}, new AbortController().signal)).toEqual({});
});
