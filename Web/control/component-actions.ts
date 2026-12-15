// Fixed executor programs only. Arguments are JSON literals, never interpolated
// as code. This runs through execute_script's existing five-second boundary.
const ACTIONS = ["inspect", "click", "fill", "select"] as const;
export type ComponentAction = (typeof ACTIONS)[number];
/** Widened for membership checks against arbitrary command names. */
export const componentActions: readonly string[] = ACTIONS;
export const isComponentAction = (name: string): name is ComponentAction =>
  componentActions.includes(name);

export interface ComponentActionArgs {
  selector: string;
  targetID?: string;
  value?: string;
}

/** Observed element state returned to the agent. */
export interface ObservedTarget {
  tag: string;
  type: string | null;
  text: string;
  value: string | null;
  checked: boolean | null;
}

export type ComponentActionResult =
  | { detached: true; observationRequired: true }
  | (ObservedTarget & { targetID: string; valueMatches?: boolean });

/**
 * Builds the execute_script body for one action. `executeComponentAction` is
 * serialised with Function#toString, so it must stay self-contained: no
 * imports, no module-level helpers, only browser globals.
 */
export function componentActionScript(
  action: string,
  args: ComponentActionArgs,
): string {
  if (!isComponentAction(action)) throw Error("Unknown component action.");
  return `return await (${executeComponentAction.toString()})(${JSON.stringify(action)},${JSON.stringify({ selector: args.selector, targetID: args.targetID, value: args.value })});`;
}
async function executeComponentAction(
  action: ComponentAction,
  args: ComponentActionArgs,
): Promise<ComponentActionResult> {
  type Target = HTMLElement &
    Partial<Pick<HTMLInputElement, "type" | "value" | "checked" | "readOnly">>;
  type Observation = {
    element: Element;
    selector: string;
    state: ObservedTarget;
    expires: number;
  };
  const nodes = document.querySelectorAll<Target>(args.selector);
  if (nodes.length !== 1) throw Error("selector_must_match_one_element");
  const element = nodes[0];
  const rect = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  if (
    !element.isConnected ||
    element.closest('[hidden],[inert],[aria-hidden="true"]') ||
    style.visibility !== "visible" ||
    style.display === "none" ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    rect.bottom <= 0 ||
    rect.right <= 0 ||
    rect.top >= innerHeight ||
    rect.left >= innerWidth ||
    element.matches(":disabled")
  )
    throw Error("target_not_interactive");
  for (
    let ancestor: HTMLElement | null = element;
    ancestor;
    ancestor = ancestor.parentElement
  ) {
    if (
      getComputedStyle(ancestor).opacity === "0" ||
      ancestor.getAttribute("aria-disabled") === "true"
    )
      throw Error("target_not_interactive");
  }
  if (element.matches('input[type="password"],input[type="file"]'))
    throw Error("target_private");
  const read = (): ObservedTarget => ({
    tag: element.tagName.toLowerCase(),
    type: element.type || null,
    text: (element.innerText || "").slice(0, 1000),
    value:
      typeof element.value === "string" ? element.value.slice(0, 4000) : null,
    checked: typeof element.checked === "boolean" ? element.checked : null,
  });
  const scope = globalThis as typeof globalThis & {
    __novaComponentTargets?: Map<string, Observation>;
  };
  const registry = (scope.__novaComponentTargets ||= new Map());
  if (action !== "inspect") {
    const observed = registry.get(args.targetID!);
    if (
      !observed ||
      observed.element !== element ||
      observed.selector !== args.selector ||
      observed.expires < Date.now() ||
      JSON.stringify(observed.state) !== JSON.stringify(read())
    )
      throw Error("stale_component_target");
    registry.delete(args.targetID!);
  }
  if (action === "click") {
    if (
      !element.matches(
        'button,input[type="button"],input[type="submit"],[role="button"]',
      )
    )
      throw Error("target_not_button");
    element.click();
  } else if (action === "fill") {
    if (
      !element.matches(
        'textarea,input:not([type]),input[type="text"],input[type="search"],input[type="number"],input[type="url"],input[type="tel"],input[type="email"]',
      ) ||
      element.readOnly
    )
      throw Error("target_not_text");
    const proto =
      element.tagName === "TEXTAREA"
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(
      element,
      args.value,
    );
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (action === "select") {
    if (
      !element.matches("select") ||
      // The value setter chooses the first matching option. Validate that
      // exact option, including inherited optgroup disabled state.
      !Array.from((element as unknown as HTMLSelectElement).options)
        .find((o) => o.value === args.value)
        ?.matches(":enabled")
    )
      throw Error("target_not_option");
    Object.getOwnPropertyDescriptor(
      HTMLSelectElement.prototype,
      "value",
    )!.set!.call(element, args.value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }
  // Let controlled inputs reconcile before reporting actual observed state.
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  if (!element.isConnected)
    return { detached: true, observationRequired: true };
  const state = read(),
    targetID = crypto.randomUUID();
  if (registry.size >= 100) registry.clear();
  registry.set(targetID, {
    element,
    selector: args.selector,
    state,
    expires: Date.now() + 30000,
  });
  return {
    targetID,
    ...state,
    ...(action === "fill" || action === "select"
      ? { valueMatches: state.value === args.value }
      : {}),
  };
}
