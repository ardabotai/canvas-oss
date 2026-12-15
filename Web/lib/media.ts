import { mediaSource } from "../control/media-policy.ts";
export { mediaURL } from "../control/media-policy.ts";
export type MediaPlacement = {
  id: string;
  src: string;
  mode: "embed";
  provider: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  clip: { x: number; y: number; width: number; height: number };
};
export function mediaPlacements(
  value: unknown,
  width: number,
  height: number,
): MediaPlacement[] {
  if (!Array.isArray(value) || value.length > 16) return [];
  const seen = new Set<string>();
  return value.flatMap((item) => {
    if (
      !item ||
      typeof item.id !== "string" ||
      !/^[a-zA-Z0-9_-]{1,80}$/.test(item.id) ||
      seen.has(item.id)
    )
      return [];
    const media = mediaSource(item.src);
    if (!media || typeof item.title !== "string" || item.title.length > 100)
      return [];
    const rects = [item, item.clip];
    if (
      rects.some(
        (r) =>
          !r ||
          !["x", "y", "width", "height"].every(
            (k) =>
              typeof r[k] === "number" &&
              Number.isFinite(r[k]) &&
              Math.abs(r[k]) <= 32768,
          ) ||
          r.width <= 0 ||
          r.height <= 0,
      )
    )
      return [];
    const x = Math.max(0, item.x, item.clip.x),
      y = Math.max(0, item.y, item.clip.y);
    const right = Math.min(
      width,
      item.x + item.width,
      item.clip.x + item.clip.width,
    );
    const bottom = Math.min(
      height,
      item.y + item.height,
      item.clip.y + item.clip.height,
    );
    if (right <= x || bottom <= y) return [];
    seen.add(item.id);
    return [
      {
        id: item.id,
        src: media.src,
        mode: media.mode as "embed",
        provider: media.provider,
        title: item.title,
        x: item.x,
        y: item.y,
        width: item.width,
        height: item.height,
        clip: { x, y, width: right - x, height: bottom - y },
      },
    ];
  });
}
