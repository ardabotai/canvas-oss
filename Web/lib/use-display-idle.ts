"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { DISPLAY_IDLE_MS } from "./display-idle";

export function useDisplayIdle(
  enabled: boolean,
  delay = DISPLAY_IDLE_MS,
  ignoreTarget?: string,
) {
  const [idle, setIdle] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reset = useCallback(() => {
    clearTimeout(timer.current);
    setIdle(false);
    if (enabled) timer.current = setTimeout(() => setIdle(true), delay);
  }, [enabled, delay]);
  useEffect(() => {
    reset();
    if (!enabled) return;
    const rest = (event: Event) => {
      // A tap on the QR must reach its click handler before it disappears.
      if (
        ignoreTarget &&
        event.target instanceof Element &&
        event.target.closest(ignoreTarget)
      )
        return;
      reset();
    };
    const opts = { passive: true } as const;
    const events = ["pointermove", "pointerdown", "keydown", "wheel"] as const;
    for (const type of events) window.addEventListener(type, rest, opts);
    return () => {
      clearTimeout(timer.current);
      for (const type of events) window.removeEventListener(type, rest);
    };
  }, [enabled, reset, ignoreTarget]);
  return { idle: enabled && idle, reset };
}
