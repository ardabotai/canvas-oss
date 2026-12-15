export const DISPLAY_IDLE_MS = 3000;
export const SCREEN_CORNER_IDLE_MS = 30_000;

export function isDisplayCanvas({
  receiver,
  fullscreen,
  persistentDevice,
  installed,
  showingComponent,
}: {
  receiver: boolean;
  fullscreen: boolean;
  persistentDevice: boolean;
  installed: boolean;
  showingComponent: boolean;
}) {
  return (
    receiver || fullscreen || persistentDevice || installed || showingComponent
  );
}

export function chromeLabel(name: string, tips: boolean) {
  return tips ? { "aria-label": name, title: name } : { "aria-label": name };
}

/** Pairing-page capture must keep compositing on appliance/headless hosts. */
export function captureMotionEnabled({
  reducedMotion,
  documentHidden,
  keepAlive,
}: {
  reducedMotion: boolean;
  documentHidden: boolean;
  keepAlive: boolean;
}) {
  if (keepAlive) return true;
  return !reducedMotion && !documentHidden;
}
