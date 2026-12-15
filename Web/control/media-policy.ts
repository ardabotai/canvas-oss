// Only public player URLs are admitted. Never allow arbitrary frames, app URLs,
// credentials, srcdoc or URLs that navigate through a provider redirect endpoint.
export const MEDIA_PROVIDERS = ["YouTube", "Vimeo"] as const;
export type MediaProvider = (typeof MEDIA_PROVIDERS)[number];

export interface MediaSource {
  src: string;
  mode: "embed";
  provider: MediaProvider;
}

const YOUTUBE_PARAMS: ReadonlySet<string> = new Set([
  "autoplay",
  "mute",
  "controls",
  "loop",
  "playlist",
  "list",
  "listType",
  "start",
  "end",
  "playsinline",
  "rel",
  "cc_load_policy",
  "cc_lang_pref",
  "hl",
]);
const VIMEO_PARAMS: ReadonlySet<string> = new Set([
  "autoplay",
  "muted",
  "controls",
  "loop",
  "playsinline",
  "h",
  "dnt",
  "title",
  "byline",
  "portrait",
]);
/** Normalises an admitted player URL, dropping unknown params; null if refused. */
export function mediaURL(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port)
      return null;
    const youtube =
      ["www.youtube.com", "www.youtube-nocookie.com"].includes(url.hostname) &&
      /^\/embed\/(?:[A-Za-z0-9_-]{11}|videoseries)$/.test(url.pathname);
    const vimeo =
      url.hostname === "player.vimeo.com" &&
      /^\/video\/[0-9]+$/.test(url.pathname);
    if (!youtube && !vimeo) return null;
    const allowed = youtube ? YOUTUBE_PARAMS : VIMEO_PARAMS;
    for (const key of [...url.searchParams.keys()])
      if (!allowed.has(key)) url.searchParams.delete(key);
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

// Classify only supported inline players; there is no external-service catalog.
export function mediaSource(value: unknown): MediaSource | null {
  const src = mediaURL(value);
  if (!src) return null;
  return {
    src,
    mode: "embed",
    provider:
      new URL(src).hostname === "player.vimeo.com" ? "Vimeo" : "YouTube",
  };
}
