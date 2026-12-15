"use client";
import { useCallback, useEffect, useRef, useState } from "react";

type FullscreenDocument = Document & {
  webkitFullscreenEnabled?: boolean;
  webkitFullscreenElement?: Element;
  webkitExitFullscreen?: () => Promise<void> | void;
};
type FullscreenElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

export function useFullscreen(onError: (message: string) => void) {
  const [supported, setSupported] = useState(false);
  const [active, setActive] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    const doc = document as FullscreenDocument;
    const sync = () => {
      setSupported(!!(doc.fullscreenEnabled || doc.webkitFullscreenEnabled));
      setActive(!!(doc.fullscreenElement || doc.webkitFullscreenElement));
    };
    sync();
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("webkitfullscreenchange", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("webkitfullscreenchange", sync);
    };
  }, []);

  const toggle = useCallback(async () => {
    if (pending.current) return;
    const doc = document as FullscreenDocument;
    const root = document.documentElement as FullscreenElement;
    if (!(doc.fullscreenEnabled || doc.webkitFullscreenEnabled)) return;
    pending.current = true;
    try {
      if (doc.fullscreenElement || doc.webkitFullscreenElement) {
        if (doc.exitFullscreen) await doc.exitFullscreen();
        else await doc.webkitExitFullscreen?.();
      } else if (root.requestFullscreen) {
        await root.requestFullscreen();
      } else {
        await root.webkitRequestFullscreen?.();
      }
    } catch {
      onError("Fullscreen unavailable. Try your browser’s fullscreen control.");
    } finally {
      pending.current = false;
    }
  }, [onError]);
  return { supported, active, toggle };
}
