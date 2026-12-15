import { type MediaPlacement } from "../lib/media";
import { mediaSource } from "../control/media-policy.ts";

// Position approved players without giving generated code a normal origin.
// The trusted outer shell revalidates every URL and rectangle independently.
export function installMediaLayout(
  report: (players: MediaPlacement[]) => void,
) {
  const ids = new WeakMap<Element, string>();
  let sequence = 0,
    previous = "";
  const measure = () => {
    const players: MediaPlacement[] = [];
    for (const element of document.querySelectorAll<HTMLElement>(
      "nova-video,iframe",
    )) {
      if (players.length >= 16) break;
      const source =
        element.getAttribute("src") ||
        element.getAttribute("data-nova-media-src");
      const media = mediaSource(source);
      const src = media?.src;
      if (!src) continue;
      if (element.tagName === "IFRAME" && element.hasAttribute("src")) {
        element.setAttribute("data-nova-media-src", src);
        element.removeAttribute("src");
      }
      const r = element.getBoundingClientRect();
      let left = Math.max(0, r.left),
        top = Math.max(0, r.top);
      let right = Math.min(innerWidth, r.right),
        bottom = Math.min(innerHeight, r.bottom);
      let visible = true;
      for (
        let parent: HTMLElement | null = element;
        parent;
        parent = parent.parentElement
      ) {
        const style = getComputedStyle(parent);
        if (
          style.display === "none" ||
          style.visibility !== "visible" ||
          Number(style.opacity) === 0 ||
          parent.hidden
        ) {
          visible = false;
          break;
        }
        if (
          parent !== element &&
          /hidden|clip|auto|scroll/.test(
            style.overflow + style.overflowX + style.overflowY,
          )
        ) {
          const bounds = parent.getBoundingClientRect();
          left = Math.max(left, bounds.left);
          top = Math.max(top, bounds.top);
          right = Math.min(right, bounds.right);
          bottom = Math.min(bottom, bounds.bottom);
        }
      }
      if (!visible || right <= left || bottom <= top) continue;
      if (!ids.has(element)) ids.set(element, "media-" + ++sequence);
      players.push({
        id: ids.get(element)!,
        src,
        mode: media!.mode as "embed",
        provider: media!.provider,
        title: (element.getAttribute("title") || "Video player").slice(0, 100),
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
        clip: { x: left, y: top, width: right - left, height: bottom - top },
      });
    }
    const encoded = JSON.stringify(players);
    if (encoded !== previous) {
      previous = encoded;
      report(players);
    }
  };
  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      measure();
    });
  };
  new MutationObserver(schedule).observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
  });
  window.addEventListener("resize", schedule);
  // Layout may also change through CSS animation or fonts without DOM mutations.
  setInterval(schedule, 200);
  schedule();
}
