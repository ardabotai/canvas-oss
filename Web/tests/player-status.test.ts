import { it, expect } from "vitest";
import { youtubeStatus, playerURL } from "../lib/player-status";

it("separates provider policy from playback and never infers success from load", () => {
  const url = playerURL(
    "https://www.youtube-nocookie.com/embed/M7lc1UVf-VE",
    "https://canvas.example",
  );
  expect(new URL(url).searchParams.get("origin")).toBe(
    "https://canvas.example",
  );
  expect(youtubeStatus("onReady", null)).toBe("ready");
  expect(youtubeStatus("onStateChange", 1)).toBe("playing");
  expect(youtubeStatus("onAutoplayBlocked", null)).toBe("gesture_required");
  for (const code of [101, 150])
    expect(youtubeStatus("onError", code)).toBe("embedding_disabled");
  expect(youtubeStatus("unexpected", 1)).toBeUndefined();
});

it("leaves non-YouTube player URLs untouched", () => {
  const src = "https://player.vimeo.com/video/1";
  expect(playerURL(src, "https://canvas.example")).toBe(src);
});
