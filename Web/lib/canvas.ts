import { z } from "zod";
import { isJSONObject } from "../../Canvas/src/bridge";
import { validateArtifact } from "../../Canvas/src/artifactValidation";
import type { GeneratedArtifact, JSONObject } from "../../Canvas/src/contracts";
export type { JSONObject };
const json = z.custom<JSONObject>(
  isJSONObject,
  "Expected a bounded JSON object",
);
const nestedSlotSchema = z
  .object({
    id: z.string().uuid(),
    title: z.string().min(1).max(100),
    format: z.enum(["react", "html"]),
    source: z.string().min(1).max(64000),
    data: json,
    version: z.number().int().positive(),
  })
  .strict();

export const componentSchema = z
  .object({
    id: z.string().uuid(),
    title: z.string().min(1).max(100),
    format: z.enum(["react", "html"]),
    source: z.string().min(1).max(240000),
    state: json,
    stateRevision: z.number().int().nonnegative(),
    data: json,
    version: z.number().int().positive(),
    template: z
      .object({
        slug: z.string().min(1).max(160),
        version: z.number().int().positive(),
        display: z
          .object({
            width: z.number(),
            height: z.number(),
            devicePixelRatio: z.number(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    /** Named nested sub-components (chart, icon, moon, …). Depth 1 only. Max 8. */
    slots: z.record(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/), nestedSlotSchema).optional(),
  })
  .strict()
  .refine(
    (c) => !c.slots || Object.keys(c.slots).length <= 8,
    "At most 8 nested slots per board",
  );
export type Component = z.infer<typeof componentSchema>;
export const workspaceSchema = z
  .object({
    version: z.literal(2),
    savedAt: z.number().finite().nonnegative().optional(),
    revision: z.number().int().nonnegative(),
    focusedID: z.string().nullable(),
    components: z.array(componentSchema).max(32),
  })
  .strict()
  .refine(
    (w) =>
      new Set(w.components.map((c) => c.id)).size === w.components.length &&
      (w.focusedID === null
        ? w.components.length === 0
        : w.components.some((c) => c.id === w.focusedID)),
    "Invalid component identities or focus",
  );
export type Workspace = z.infer<typeof workspaceSchema>;
export const emptyWorkspace = (): Workspace => ({
  version: 2,
  revision: 0,
  focusedID: null,
  components: [],
});
export function artifactFor(c: Component): GeneratedArtifact {
  return {
    format: "react",
    id: c.id,
    source: c.source,
    definition: {
      id: c.id,
      version: c.version,
      title: c.title,
      description: "",
      examples: [],
      paramsSchema: { type: "object" },
      dataAdapters: [],
      actions: ["set_params"],
      renderer: "generated",
      liveUpdate: { mode: "stream", intervalSeconds: 1, staleAfterSeconds: 5 },
    },
    stateSchema: { type: "object" },
    initialState: c.state,
    initialParams: {},
    examples: [],
    sources: [],
  };
}
export function validateComponent(c: Component) {
  componentSchema.parse(c);
  if (c.format === "react") validateArtifact(artifactFor(c));
}
export function parseWorkspace(value: unknown): Workspace {
  // Import the earlier browser prototype without its conversations or credentials.
  if (
    value &&
    typeof value === "object" &&
    "version" in value &&
    value.version === 1
  ) {
    const old = value as unknown as {
      components: {
        id: string;
        artifact: GeneratedArtifact;
        state: JSONObject;
        stateRevision: number;
      }[];
      focusedID: string | null;
      revision: number;
    };
    value = {
      version: 2,
      revision: old.revision,
      focusedID: old.focusedID,
      components: old.components.map((c) => ({
        id: c.id,
        title: c.artifact.definition.title,
        format: "react",
        source: c.artifact.source,
        state: c.state,
        stateRevision: c.stateRevision,
        data: {},
        version: c.artifact.definition.version,
      })),
    };
  }
  const result = workspaceSchema.parse(value);
  result.components.forEach(validateComponent);
  return result;
}
export function replaceComponent(
  w: Workspace,
  c: Component,
  target?: string,
): Workspace {
  validateComponent(c);
  const components = [...w.components];
  if (target) {
    const index = components.findIndex((c) => c.id === target);
    if (index < 0) throw Error("Component not found.");
    components[index] = c;
  } else {
    if (components.length >= 32)
      throw Error("Canvas is full. Export or remove a component first.");
    components.splice(
      components.findIndex((c) => c.id === w.focusedID) + 1,
      0,
      c,
    );
  }
  return { ...w, revision: w.revision + 1, components, focusedID: c.id };
}
/** Agent data feed: replace by default, or shallow-merge keys when merge is true. Host still injects data.now on the wire. */
export function applyComponentData(
  current: JSONObject,
  next: JSONObject,
  merge = false,
): JSONObject {
  const data = merge ? { ...current, ...next } : next;
  if (!isJSONObject(data)) throw Error("Expected a bounded JSON object");
  return data;
}
