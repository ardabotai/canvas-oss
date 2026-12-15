export function isFullscreenShortcut(event: KeyboardEvent) {
  return (
    event.isTrusted &&
    !event.defaultPrevented &&
    !event.repeat &&
    !event.isComposing &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    event.key.toLowerCase() === "f" &&
    !event
      .composedPath()
      .some(
        (target) =>
          target instanceof HTMLElement &&
          (target.isContentEditable ||
            target.matches("input,textarea,select,[role='textbox']")),
      )
  );
}
