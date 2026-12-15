import { expect, it } from "vitest";
import {
  DISPLAY_IDLE_MS,
  captureMotionEnabled,
  chromeLabel,
  isDisplayCanvas,
} from "../lib/display-idle";
it("keeps capture motion on appliance/headless pairing even when the document is hidden", () => {
  expect(
    captureMotionEnabled({
      reducedMotion: false,
      documentHidden: true,
      keepAlive: true,
    }),
  ).toBe(true);
  expect(
    captureMotionEnabled({
      reducedMotion: true,
      documentHidden: true,
      keepAlive: true,
    }),
  ).toBe(true);
  expect(
    captureMotionEnabled({
      reducedMotion: false,
      documentHidden: true,
      keepAlive: false,
    }),
  ).toBe(false);
  expect(
    captureMotionEnabled({
      reducedMotion: true,
      documentHidden: false,
      keepAlive: false,
    }),
  ).toBe(false);
  expect(
    captureMotionEnabled({
      reducedMotion: false,
      documentHidden: false,
      keepAlive: false,
    }),
  ).toBe(true);
});

it("treats Cast, fullscreen, appliance, installed and living canvases as display mode", () => {
  const off = {
    receiver: false,
    fullscreen: false,
    persistentDevice: false,
    installed: false,
    showingComponent: false,
  };
  expect(isDisplayCanvas(off)).toBe(false);
  expect(isDisplayCanvas({ ...off, receiver: true })).toBe(true);
  expect(isDisplayCanvas({ ...off, fullscreen: true })).toBe(true);
  expect(isDisplayCanvas({ ...off, persistentDevice: true })).toBe(true);
  expect(isDisplayCanvas({ ...off, installed: true })).toBe(true);
  expect(isDisplayCanvas({ ...off, showingComponent: true })).toBe(true);
});

it("omits native title attributes when chrome tips are gated", () => {
  expect(DISPLAY_IDLE_MS).toBe(3000);
  expect(chromeLabel("Boston weather", true)).toEqual({
    "aria-label": "Boston weather",
    title: "Boston weather",
  });
  expect(chromeLabel("Gallery Art Blocks", false)).toEqual({
    "aria-label": "Gallery Art Blocks",
  });
});
