import { parseWorkspace, type Workspace } from "./canvas";

function failure(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

/** One committed revision at a time; the native checkpoint is authoritative. */
export function createWorkspaceCommitter(options: {
  current: () => Workspace;
  persistBrowser: (workspace: Workspace) => void;
  persistHost: () => ((workspace: Workspace) => Promise<void>) | undefined;
  publish: (workspace: Workspace) => void;
}) {
  let saving = false;
  let uncertain = false;
  return async (next: Workspace) => {
    if (uncertain)
      throw failure(
        "recovery_unknown_outcome",
        "The previous save outcome is unknown. Reload to recover the durable revision before continuing.",
      );
    if (saving)
      throw failure("busy", "A canvas save is in progress. Read it again.");
    const baseRevision = options.current().revision;
    if (next.revision !== baseRevision + 1)
      throw failure("conflict", "Canvas changed before saving. Read it again.");
    // Strict parsing excludes draft/candidate fields at the durable boundary.
    const saved = parseWorkspace({ ...next, savedAt: Date.now() });
    saving = true;
    try {
      const host = options.persistHost();
      if (host) {
        try {
          await host(saved);
        } catch (e) {
          if ((e as { code?: string })?.code === "recovery_unknown_outcome")
            uncertain = true;
          throw e;
        }
      }
      // Startup restore and all mutations must respect this gate. Do not publish
      // a stale revision if the page was replaced while the host acknowledged.
      if (options.current().revision !== baseRevision)
        throw failure(
          "conflict",
          "Canvas changed while saving. Reload before continuing.",
        );
      try {
        options.persistBrowser(saved);
      } catch {
        // A successful native fsync already committed this revision. Browser
        // storage is a cache in that mode and must not turn success into failure.
        if (!host)
          throw failure(
            "storage_error",
            "Could not save this canvas. Export your tools and free browser storage.",
          );
      }
      options.publish(saved);
    } finally {
      saving = false;
    }
  };
}
