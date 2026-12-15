import { emptyWorkspace, parseWorkspace, type Workspace } from "./canvas";

/** Only the committed workspace is recoverable. Drafts/candidates live elsewhere. */
export function recoverWorkspace(stored: string | null): {
  workspace: Workspace;
  status: "empty" | "restored" | "unavailable";
} {
  if (!stored) return { workspace: emptyWorkspace(), status: "empty" };
  try {
    if (stored.length > 10 * 1024 * 1024) throw Error("oversized");
    const workspace = parseWorkspace(JSON.parse(stored));
    return {
      workspace,
      status: workspace.components.length ? "restored" : "empty",
    };
  } catch {
    // Leave the bad record intact for explicit repair/export; never partially restore.
    return { workspace: emptyWorkspace(), status: "unavailable" };
  }
}

export function recoveryMetadata(
  workspace: Workspace,
  restoredVersions: ReadonlyMap<string, number>,
  savedAt: number | undefined,
) {
  const focused = workspace.components.find(
    (c) => c.id === workspace.focusedID,
  );
  const restored =
    !!focused && restoredVersions.get(focused.id) === focused.version;
  return {
    status: restored ? ("restored" as const) : ("current" as const),
    savedAt: restored ? (savedAt ?? null) : null,
    // A storage write, successful connection, clock tick or paint says nothing
    // about the age of the observations supplied to authored content.
    dataFreshness: "unknown" as const,
  };
}
