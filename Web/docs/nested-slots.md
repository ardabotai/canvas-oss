# Nested board slots

Pain: editing one region of a fullscreen catalog board (weather chart carousel, condition icon, moon) forced a whole-board `prepare_draft` → preview → `publish_draft`, even when the parent shell was fine.

## Design

Smallest viable slice:

1. **Named slots on a parent component** — optional `component.slots[name]` map (max 8, depth 1). Each slot has its own nested `componentID`, title, format, source (≤64KB), data, and version.
2. **`set_component_data({ componentID, slot, data, merge? })`** — updates only that slot's data. Parent board source is unchanged; no republish.
3. **`prepare_draft` / `update_draft` with `slot`** — requires `action:"update"` + parent `componentID`. The private draft's `component` **is the slot**; `previewURL` / `screenshot_draft` therefore preview **only that slot**. Draft summary includes `previewScope:"slot"`.
4. **`publish_draft`** for a slot draft patches `parent.slots[name]` and leaves the parent `source` untouched. Live paint receipt is still required.

## Agent contract

Documented in `/agent` + generated `SKILL.md`: prefer slot-scoped tools when only a sub-region changes. Whole-board draft/preview remains for novel UI or parent shell edits.

## Live visibility

The parent declares a region with `data-nova-slot="chart"` on a visible element
with nonzero width and height. The host measures and bounds these regions, then
composes separate opaque-origin frames over them. A slot publish keeps the parent
frame/source/version and sibling frames intact; its receipt waits for parent and
all active slot frames at the same scene revision. A missing/hidden region cannot
produce a successful publish receipt.

Weather declares chart, icon and moon regions. Unedited seed shells leave the
catalog rendering visible. Publishing a slot (version > 1), or supplying nonempty
slot data, activates that region. Slot data overlays the parent data, preserving
units and source timestamps unless explicitly overridden. Deep nesting remains
unsupported. Slot state is read-only; use `set_component_data({slot})` for updates.
For small icon/moon regions, author compact SVG/HTML rather than a full-screen UI.
Old saved weather sources without markers require one catalog render to adopt the
regions. A moon region is available when the board has moon data.

## Limits

- Vendor copies of `commands.mjs` stay byte-identical (`LocalConnector/vendor`, `Appliance/vendor`).
- Slot source ≤64KB; parent source still ≤240KB.
- Physical-device qualification remains separate; see `Appliance/docs/hardware-acceptance.md`.
