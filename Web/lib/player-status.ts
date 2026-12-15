// Observe only explicitly allowed players. Never load provider JS into the
// trusted owner document, or forward provider commands from component code.
export const playbackStates = [
  "unknown",
  "ready",
  "playing",
  "buffering",
  "paused",
  "ended",
  "gesture_required",
  "embedding_disabled",
  "unavailable",
  "player_error",
] as const;
export type PlaybackState = (typeof playbackStates)[number];
export function playerURL(src: string, origin: string) {
  const url = new URL(src);
  if (
    url.hostname === "www.youtube.com" ||
    url.hostname === "www.youtube-nocookie.com"
  ) {
    url.searchParams.set("enablejsapi", "1");
    url.searchParams.set("origin", origin);
  }
  return url.href;
}
export function youtubeStatus(
  event: string,
  info: unknown,
): PlaybackState | undefined {
  if (event === "onReady") return "ready";
  if (event === "onAutoplayBlocked") return "gesture_required";
  if (event === "onError")
    return info === 101 || info === 150
      ? "embedding_disabled"
      : info === 100
        ? "unavailable"
        : "player_error";
  if (event === "onStateChange") {
    switch (info) {
      case 0:
        return "ended";
      case 1:
        return "playing";
      case 2:
        return "paused";
      case 3:
        return "buffering";
    }
  }
}
export function observePlayer(frame: HTMLIFrameElement) {
  const url = new URL(frame.src);
  if (url.searchParams.get("enablejsapi") !== "1") return () => {};
  const post = (message: object) =>
    frame.contentWindow?.postMessage(
      JSON.stringify({
        ...message,
        id: frame.dataset.mediaSlot,
        channel: "widget",
      }),
      url.origin,
    );
  const listen = () => post({ event: "listening" });
  let attempts = 0;
  const timer = setInterval(() => {
    if (++attempts > 12) clearInterval(timer);
    else listen();
  }, 500);
  const receive = (e: MessageEvent) => {
    if (
      e.origin !== url.origin ||
      e.source !== frame.contentWindow ||
      typeof e.data !== "string" ||
      e.data.length > 100000
    )
      return;
    try {
      const msg = JSON.parse(e.data);
      if (msg.event === "onReady") {
        clearInterval(timer);
        for (const event of ["onStateChange", "onError", "onAutoplayBlocked"])
          post({ event: "command", func: "addEventListener", args: [event] });
      }
      const status = youtubeStatus(msg.event, msg.info);
      if (status) frame.dataset.playback = status;
    } catch {
      /* Other provider messages are outside this contract. */
    }
  };
  window.addEventListener("message", receive);
  frame.addEventListener("load", listen);
  listen();
  return () => {
    clearInterval(timer);
    window.removeEventListener("message", receive);
    frame.removeEventListener("load", listen);
  };
}
