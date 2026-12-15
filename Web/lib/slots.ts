import { z } from "zod";
import { isJSONObject } from "../../Canvas/src/bridge";
import {
  applyComponentData,
  type Component,
  type JSONObject,
  validateComponent,
} from "./canvas";

/** Nested slot name: chart, icon, moon, … */
export const slotNameSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_-]{0,63}$/, "Invalid slot name")
  .max(64);

export const nestedSlotSchema = z
  .object({
    id: z.string().uuid(),
    title: z.string().min(1).max(100),
    format: z.enum(["react", "html"]),
    source: z.string().min(1).max(64000),
    data: z.custom<JSONObject>(isJSONObject, "Expected a bounded JSON object"),
    version: z.number().int().positive(),
  })
  .strict();

export type NestedSlot = z.infer<typeof nestedSlotSchema>;

export const MAX_SLOTS = 8;
export type SlotPlacement = {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
};
export function activeSlots(c: Component) {
  return Object.entries(c.slots ?? {}).filter(
    ([, s]) => s.version > 1 || Object.keys(s.data).length > 0,
  );
}
export function slotPlacements(
  value: unknown,
  c: Component,
  width: number,
  height: number,
): SlotPlacement[] {
  if (!Array.isArray(value) || value.length > MAX_SLOTS) return [];
  const names = new Set(activeSlots(c).map(([name]) => name));
  return value.flatMap((r) => {
    if (
      !r ||
      !names.has(r.name) ||
      ![r.x, r.y, r.width, r.height].every(Number.isFinite) ||
      r.width <= 0 ||
      r.height <= 0
    )
      return [];
    const x = Math.max(0, r.x),
      y = Math.max(0, r.y);
    const right = Math.min(width, r.x + r.width),
      bottom = Math.min(height, r.y + r.height);
    if (right <= x || bottom <= y) return [];
    names.delete(r.name);
    return [{ name: r.name, x, y, width: right - x, height: bottom - y }];
  });
}

export type SlotSeed = {
  name: string;
  title: string;
  format: "react" | "html";
  source: string;
  data?: JSONObject;
};

export function slotSummaries(component: Component) {
  const slots = component.slots;
  if (!slots) return undefined;
  return Object.entries(slots).map(([name, slot]) => ({
    name,
    componentID: slot.id,
    title: slot.title,
    format: slot.format,
    version: slot.version,
  }));
}

export function getSlot(component: Component, name: string): NestedSlot {
  const slot = component.slots?.[name];
  if (!slot)
    throw Object.assign(Error(`Unknown slot "${name}".`), {
      code: "not_found",
    });
  return slot;
}

export function ensureSlotMap(
  component: Component,
): NonNullable<Component["slots"]> {
  return { ...(component.slots ?? {}) };
}

/** Replace or create one nested slot on a parent board. Parent source is unchanged. */
export function putSlot(
  parent: Component,
  name: string,
  slot: NestedSlot,
): Component {
  slotNameSchema.parse(name);
  nestedSlotSchema.parse(slot);
  const slots = ensureSlotMap(parent);
  if (!(name in slots) && Object.keys(slots).length >= MAX_SLOTS)
    throw Object.assign(Error(`At most ${MAX_SLOTS} nested slots per board.`), {
      code: "invalid",
    });
  slots[name] = slot;
  const next: Component = { ...parent, slots };
  validateComponent(next);
  return next;
}

export function setSlotData(
  parent: Component,
  name: string,
  data: JSONObject,
  merge = false,
): Component {
  const current = getSlot(parent, name);
  const nextData = applyComponentData(current.data, data, merge);
  return putSlot(parent, name, { ...current, data: nextData });
}

/** Seed declared catalog slots with stable IDs when painting a board. */
export function seedSlots(
  parent: Component,
  seeds: SlotSeed[],
  idFactory: () => string = () => crypto.randomUUID(),
): Component {
  if (!seeds.length) return parent;
  let next = parent;
  for (const seed of seeds) {
    if (next.slots?.[seed.name]) continue;
    const slot: NestedSlot = {
      id: idFactory(),
      title: seed.title,
      format: seed.format,
      source: seed.source,
      data: seed.data ?? {},
      version: 1,
    };
    next = putSlot(next, seed.name, slot);
  }
  return next;
}

/** Promote a nested slot into a previewable Component (no further nesting). */
export function slotAsComponent(slot: NestedSlot): Component {
  return {
    id: slot.id,
    title: slot.title,
    format: slot.format,
    source: slot.source,
    state: {},
    stateRevision: 0,
    data: slot.data,
    version: slot.version,
  };
}

export function componentAsSlot(component: Component): NestedSlot {
  if (component.slots && Object.keys(component.slots).length)
    throw Object.assign(Error("Nested slots cannot contain further slots."), {
      code: "invalid",
    });
  return nestedSlotSchema.parse({
    id: component.id,
    title: component.title,
    format: component.format,
    source: component.source,
    data: component.data,
    version: component.version,
  });
}
