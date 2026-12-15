import { expect, it } from "vitest";
import { mediaURL, mediaPlacements } from "../lib/media";
import { instructionsJson, instructions } from "../control/instructions.mjs";
it("admits only canonical HTTPS player paths and safe player options", () => {
  expect(
    mediaURL(
      "https://www.youtube.com/embed/M7lc1UVf-VE?autoplay=1&origin=https://evil.test&redirect=x#secret",
    ),
  ).toBe("https://www.youtube.com/embed/M7lc1UVf-VE?autoplay=1");
  expect(
    mediaURL("https://www.youtube-nocookie.com/embed/M7lc1UVf-VE"),
  ).toBeTruthy();
  expect(
    mediaURL("https://www.youtube.com/embed/videoseries?list=PL123"),
  ).toBeTruthy();
  expect(
    mediaURL("https://player.vimeo.com/video/123456?h=abc&muted=1"),
  ).toBeTruthy();
  for (const bad of [
    "https://nova.test/control/owner",
    "https://evil.test/embed/M7lc1UVf-VE",
    "https://www.youtube.com.evil.test/embed/M7lc1UVf-VE",
    "https://user:pass@www.youtube.com/embed/M7lc1UVf-VE",
    "https://www.youtube.com:8443/embed/M7lc1UVf-VE",
    "http://www.youtube.com/embed/M7lc1UVf-VE",
    "https://www.youtube.com/redirect?next=https://nova.test",
    "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    "data:text/html,hello",
    "javascript:alert(1)",
    "https://www.youtube.com/embed/%2e%2e/redirect",
    null,
  ])
    expect(mediaURL(bad)).toBeNull();
});
it("bounds untrusted placement messages to the component surface", () => {
  const item = {
    id: "one",
    src: "https://www.youtube.com/embed/M7lc1UVf-VE",
    title: "Test",
    x: -20,
    y: 5,
    width: 600,
    height: 300,
    clip: { x: -10, y: 0, width: 1000, height: 1000 },
  };
  expect(mediaPlacements([item], 400, 200)[0].clip).toEqual({
    x: 0,
    y: 5,
    width: 400,
    height: 195,
  });
  expect(mediaPlacements([item, item], 400, 200)).toHaveLength(1);
  for (const change of [
    { x: NaN },
    { height: Infinity },
    { width: 9999999 },
    { clip: null },
    { src: "https://evil.test" },
    { title: "x".repeat(101) },
    { id: {} },
  ])
    expect(mediaPlacements([{ ...item, ...change }], 400, 200)).toEqual([]);
  expect(mediaPlacements(Array(17).fill(item), 400, 200)).toEqual([]);
});
it("publishes the same supported media contract in machine and readable agent guidance", () => {
  expect(instructionsJson().media.providers).toEqual(["YouTube", "Vimeo"]);
  expect(instructions()).toContain("<nova-video");
  expect(instructions()).toContain("not external media playback");
  expect(instructions()).toContain("no mouse or keyboard");
  expect(instructions()).toContain("no subscription-service catalog");
  expect(instructionsJson().media.capability).toContain("always false");
  expect(instructionsJson().media).not.toHaveProperty("externalPlayers");
  expect(instructionsJson().media).not.toHaveProperty("unsupportedProviders");
});

it("subscription URLs cannot become players or launch actions", async () => {
  const { mediaSource } = await import("../control/media-policy.ts");
  for (const src of [
    "https://www.netflix.com/",
    "https://www.hulu.com/",
    "https://www.disneyplus.com/",
    "https://www.primevideo.com/",
    "https://www.amazon.com/gp/video/detail/B123",
    "https://tv.youtube.com/watch?v=abc",
    "https://www.hbomax.com/",
    "https://www.peacocktv.com/",
  ]) {
    expect(mediaSource(src)).toBeNull();
    expect(mediaURL(src)).toBeNull();
    expect(
      mediaPlacements(
        [
          {
            id: "forged",
            src,
            title: "TV",
            mode: "embed",
            x: 0,
            y: 0,
            width: 320,
            height: 220,
            clip: { x: 0, y: 0, width: 320, height: 220 },
          },
        ],
        400,
        300,
      ),
    ).toEqual([]);
  }
});
