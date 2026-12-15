"use client";

import { useEffect, useRef, useState } from "react";

interface InstallEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export function usePWA(onNotice: (message: string) => void) {
  const [installed, setInstalled] = useState(false);
  const [installing, setInstalling] = useState(false);
  const prompt = useRef<InstallEvent | null>(null);

  useEffect(() => {
    const standalone = matchMedia("(display-mode: standalone)");
    const fullscreen = matchMedia("(display-mode: fullscreen)");
    const sync = () =>
      setInstalled(
        standalone.matches ||
          fullscreen.matches ||
          Boolean(
            (navigator as Navigator & { standalone?: boolean }).standalone,
          ),
      );
    const available = (event: Event) => {
      event.preventDefault();
      prompt.current = event as InstallEvent;
    };
    const complete = () => {
      prompt.current = null;
      setInstalled(true);
    };
    sync();
    standalone.addEventListener("change", sync);
    fullscreen.addEventListener("change", sync);
    window.addEventListener("beforeinstallprompt", available);
    window.addEventListener("appinstalled", complete);
    if ("serviceWorker" in navigator && window.isSecureContext) {
      // Updates activate after existing windows close; never reload a live canvas.
      void navigator.serviceWorker
        .register("/sw.js", { scope: "/", updateViaCache: "none" })
        .catch(() => {
          // Installation remains usable without offline support (e.g. private browsing).
        });
    }
    return () => {
      standalone.removeEventListener("change", sync);
      fullscreen.removeEventListener("change", sync);
      window.removeEventListener("beforeinstallprompt", available);
      window.removeEventListener("appinstalled", complete);
    };
  }, []);

  const install = async () => {
    if (installing) return;
    const event = prompt.current;
    if (event) {
      prompt.current = null;
      setInstalling(true);
      try {
        await event.prompt();
        const choice = await event.userChoice;
        if (choice.outcome === "accepted") setInstalled(true);
      } catch {
        onNotice(
          "Installation could not open. Use your browser’s menu to install canvas.",
        );
      } finally {
        setInstalling(false);
      }
      return;
    }
    const appleMobile =
      /iPhone|iPad|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const safari =
      /Safari/.test(navigator.userAgent) &&
      !/Chrome|Chromium|Edg|OPR|CriOS|FxiOS/.test(navigator.userAgent);
    onNotice(
      appleMobile
        ? "To install canvas, open the Share menu and choose Add to Home Screen. If unavailable, open this page in Safari."
        : safari
          ? "To install canvas, choose File → Add to Dock in Safari."
          : "To install canvas, use the install icon in the address bar or your browser’s menu. If installation isn’t offered, keep using canvas in this tab.",
    );
  };

  return { installed, installing, install };
}
