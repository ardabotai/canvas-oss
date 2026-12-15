import { parseWorkspace, type Workspace } from "./canvas";

export type RecoveryHost = {
  __novaRecoveryReady?: Promise<void>;
  __novaRecoveryWorkspace?: unknown;
  __novaRecoveryTabID?: string;
  __novaRecoveryCheckpointStatus?: string;
};

/** Load the latest native revision before selecting browser storage or a tab. */
export async function awaitRecovery(
  host: RecoveryHost,
  signal: AbortSignal,
  timeoutMs = 10000,
): Promise<{ workspace?: Workspace; tabID?: string }> {
  const unavailable = () =>
    Object.assign(
      Error("Durable recovery is unavailable. Reload before continuing."),
      { code: "recovery_unavailable" },
    );
  if (signal.aborted) throw unavailable();
  if (!host.__novaRecoveryReady) return {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled: (() => void) | undefined;
  try {
    await Promise.race([
      host.__novaRecoveryReady,
      new Promise<never>((_, reject) => {
        cancelled = () => reject(unavailable());
        signal.addEventListener("abort", cancelled, { once: true });
        timer = setTimeout(cancelled, timeoutMs);
      }),
    ]);
    if (
      signal.aborted ||
      !["restored", "empty"].includes(host.__novaRecoveryCheckpointStatus || "")
    )
      throw unavailable();
    const workspace =
      host.__novaRecoveryWorkspace === undefined
        ? undefined
        : parseWorkspace(host.__novaRecoveryWorkspace);
    if (host.__novaRecoveryCheckpointStatus === "restored" && !workspace)
      throw unavailable();
    return { workspace, tabID: host.__novaRecoveryTabID };
  } catch {
    throw unavailable();
  } finally {
    clearTimeout(timer);
    if (cancelled) signal.removeEventListener("abort", cancelled);
  }
}
