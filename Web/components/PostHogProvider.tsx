"use client";

import posthog from "posthog-js";
import { useEffect, useRef, Suspense } from "react";
import { usePathname, useSearchParams } from "next/navigation";

export function getDnt(nav: any, win: any) {
  return nav?.doNotTrack || win?.doNotTrack || nav?.msDoNotTrack;
}

export function isLocalhostHost(
  hostname: string | null | undefined,
): boolean {
  if (!hostname) return false;
  let host = hostname.trim().toLowerCase();
  if (!host) return false;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end > 0) host = host.slice(1, end);
  } else if ((host.match(/:/g) ?? []).length === 1) {
    // Hostname normally excludes the port; strip it defensively
    // (localhost:3100, 127.0.0.1:3110). Bare IPv6 has multiple colons.
    host = host.split(":")[0];
  }
  if (host.endsWith(".")) host = host.slice(0, -1);
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "0.0.0.0"
  );
}

function currentHostname(): string {
  const win: any = typeof window !== "undefined" ? window : {};
  const fromLocation = win?.location?.hostname;
  if (typeof fromLocation === "string" && fromLocation) return fromLocation;
  if (typeof win?.origin === "string" && win.origin) {
    try {
      return new URL(win.origin).hostname;
    } catch {
      return "";
    }
  }
  return "";
}

export function isAnalyticsPath(
  pathname: string | null | undefined,
): boolean {
  return (
    pathname === "/cast" ||
    pathname?.startsWith("/cast/") === true ||
    pathname === "/appliance" ||
    pathname?.startsWith("/appliance/") === true
  );
}

function PostHogPageView() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const query = searchParams?.toString();
  const lastCapturedURL = useRef<string | null>(null);

  useEffect(() => {
    // Only track analytics on intended routes (like /cast, /appliance)
    if (!isAnalyticsPath(pathname)) {
      lastCapturedURL.current = null;
      return;
    }
    // Never capture from local dev/QA hosts, even if the SDK somehow loaded.
    if (isLocalhostHost(currentHostname())) return;

    const url = window.origin + pathname + (query ? "?" + query : "");
    if (lastCapturedURL.current === url) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let retries = 0;
    const capture = () => {
      if (isLocalhostHost(currentHostname())) return;
      const dnt = getDnt(navigator, window);
      if (dnt === "1" || dnt === "yes" || dnt === "true") return;
      if (posthog.__loaded) {
        posthog.capture("$pageview", { $current_url: url });
        lastCapturedURL.current = url;
      } else if (retries++ < 20) {
        // Child effects run before the provider's init effect on direct loads.
        timer = setTimeout(capture, 50);
      }
    };

    capture();
    return () => clearTimeout(timer);
  }, [pathname, query]);
  return null;
}

export function PostHogProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const initialized = useRef(false);

  // Initialize lazily after navigation reaches an intended analytics route.
  useEffect(() => {
    if (initialized.current || !isAnalyticsPath(pathname)) return;
    // Never init PostHog from local dev/QA hosts (any port); there is no
    // dev project to fall back to, so local runs must send nothing.
    if (isLocalhostHost(currentHostname())) return;
    const dnt = getDnt(
      typeof navigator !== "undefined" ? navigator : {},
      typeof window !== "undefined" ? window : {},
    );
    if (dnt === "1" || dnt === "yes" || dnt === "true") return;

    initialized.current = true;
    posthog.init("phc_o6rjBSmewEGkG48XnbczfEETWM4tuHSth57cZkF9zY2r", {
      api_host: "https://us.i.posthog.com",
      person_profiles: "identified_only",
      // Nova displays intentionally run in headless Chrome. The SDK otherwise
      // silently drops their pageviews as bot traffic, even after init succeeds.
      opt_out_useragent_filter: true,
      disable_session_recording: true,
      disable_capture_url_hashes: true,
      autocapture: false,
      enable_heatmaps: false,
      capture_dead_clicks: false,
      capture_performance: false,
      capture_exceptions: false,
      capture_pageleave: false,
      capture_pageview: false, // Handle manually to tie to Next.js router
      advanced_disable_feature_flags: true,
      advanced_disable_flags: true,
      disable_surveys: true,
      disable_product_tours: true,
      sanitize_properties: (properties) => {
        // Strip fragments from URL properties to prevent token leaks.
        if (
          properties &&
          properties.$current_url &&
          properties.$current_url.includes("#")
        ) {
          properties.$current_url = properties.$current_url.split("#")[0];
        }
        if (
          properties &&
          properties.$session_entry_url &&
          properties.$session_entry_url.includes("#")
        ) {
          properties.$session_entry_url =
            properties.$session_entry_url.split("#")[0];
        }
        return properties;
      },
    });
  }, [pathname]);

  return (
    <>
      <Suspense fallback={null}>
        <PostHogPageView />
      </Suspense>
      {children}
    </>
  );
}
