// The canvas always fills the viewport; auto-hiding controls overlay it.
// Measure on every agent read: resizing, fullscreen and moving between displays
// can change these independently of the saved workspace revision.
export function readDisplay(container: HTMLElement | null) {
  const bounds = container?.getBoundingClientRect();
  const width = bounds?.width ?? 0;
  const height = bounds?.height ?? 0;
  const devicePixelRatio = window.devicePixelRatio || 1;
  return {
    container: { width, height },
    viewport: { width: window.innerWidth, height: window.innerHeight },
    screen: { width: window.screen.width, height: window.screen.height },
    devicePixelRatio,
    suggestedBackingStore: {
      width: Math.round(width * devicePixelRatio),
      height: Math.round(height * devicePixelRatio),
    },
    physicalDpi: null,
  };
}
