import { type Component } from "./canvas";
import { type readDisplay } from "./display";

export type Draft = {
  draftID: string;
  version: number;
  expiresAt: number;
  action: "create" | "update";
  componentID?: string;
  /** When set, draft targets a named nested slot on the parent board; preview is slot-only. */
  slot?: string;
  baseRevision: number;
  component: Component;
  display: ReturnType<typeof readDisplay>;
};
export const DRAFT_TTL = 15 * 60 * 1000;
export function draftSummary(draft: Draft | null) {
  if (!draft || draft.expiresAt <= Date.now()) return null;
  const { component, ...summary } = draft;
  return {
    ...summary,
    title: component.title,
    ...(draft.slot
      ? { slot: draft.slot, previewScope: "slot" as const }
      : { previewScope: "board" as const }),
  };
}
export function sameTarget(a: Draft["display"], b: Draft["display"]) {
  return (
    a.container.width === b.container.width &&
    a.container.height === b.container.height &&
    a.devicePixelRatio === b.devicePixelRatio
  );
}
