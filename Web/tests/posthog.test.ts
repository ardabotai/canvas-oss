import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useEffect, useRef } from "react";
import posthog from "posthog-js";
import {
  getDnt,
  isAnalyticsPath,
  isLocalhostHost,
  PostHogProvider,
} from "../components/PostHogProvider";

describe("isAnalyticsPath", () => {
  it.each([
    "/cast",
    "/cast/",
    "/cast/abc",
    "/appliance",
    "/appliance/x/y",
  ])("matches %s", (pathname) => {
    expect(isAnalyticsPath(pathname)).toBe(true);
  });

  it.each([
    "/casting",
    "/castaway",
    "/appliances",
    "/applianceX",
    "/",
    "/foo/cast",
    "",
    null,
    undefined,
  ])("does not match %s", (pathname) => {
    expect(isAnalyticsPath(pathname)).toBe(false);
  });
});

describe("isLocalhostHost", () => {
  it.each([
    "localhost",
    "LOCALHOST",
    "localhost.",
    "app.localhost",
    "localhost:3100",
    "127.0.0.1",
    "127.0.0.1:3110",
    "::1",
    "[::1]",
    "[::1]:3100",
    "0.0.0.0",
    "0.0.0.0:3110",
  ])("treats %s as local", (hostname) => {
    expect(isLocalhostHost(hostname)).toBe(true);
  });

  it.each([
    "nova.example",
    "nova.ardabot.ai",
    "127.0.0.1.example.com",
    "localhost.example.com",
    "notlocalhost",
    "",
    "   ",
    null,
    undefined,
  ])("treats %s as not local", (hostname) => {
    expect(isLocalhostHost(hostname)).toBe(false);
  });
});

const route = vi.hoisted(() => ({ pathname: "/cast", query: "" }));
vi.mock("next/navigation", () => ({
  usePathname: () => route.pathname,
  useSearchParams: () => new URLSearchParams(route.query),
}));
vi.mock("posthog-js", () => ({
  default: { __loaded: false, init: vi.fn(), capture: vi.fn() },
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: vi.fn(),
  useRef: vi.fn((current) => ({ current })),
}));

// Drive the real effect callbacks with child-before-parent ordering and retain
// both refs across navigation/effect replay, without a DOM dependency.
function mountEffects() {
  const provider = PostHogProvider({ children: null });
  const initialize = vi.mocked(useEffect).mock.lastCall![0];
  const initializedRef = vi.mocked(useRef).mock.results.at(-1)!.value;
  const pageview = provider.props.children[0].props.children;
  let pageviewRef: ReturnType<typeof useRef> | undefined;
  const renderInitialize = () => {
    vi.mocked(useRef).mockReturnValueOnce(initializedRef);
    PostHogProvider({ children: null });
    return vi.mocked(useEffect).mock.lastCall![0];
  };
  const renderPageview = () => {
    if (pageviewRef) vi.mocked(useRef).mockReturnValueOnce(pageviewRef);
    pageview.type(pageview.props);
    pageviewRef = vi.mocked(useRef).mock.results.at(-1)!.value;
    return vi.mocked(useEffect).mock.lastCall![0];
  };
  const capture = renderPageview();
  return { initialize, capture, renderInitialize, renderPageview };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.mocked(useRef).mockImplementation((current) => ({ current }));
  vi.stubGlobal("window", {
    origin: "https://nova.example",
    location: { hash: "#fixture-fragment" },
  });
  vi.stubGlobal("navigator", { doNotTrack: "0" });
  route.pathname = "/cast";
  route.query = "";
  posthog.__loaded = false;
  vi.mocked(posthog.init).mockImplementation(() => {
    posthog.__loaded = true;
    return posthog;
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("PostHog pageviews", () => {
  it("captures a direct /cast load once after the parent initializes", () => {
    const effects = mountEffects();
    const cleanup = effects.capture();
    expect(posthog.capture).not.toHaveBeenCalled();
    effects.initialize();
    vi.advanceTimersByTime(50);
    expect(posthog.capture).toHaveBeenCalledExactlyOnceWith("$pageview", {
      $current_url: "https://nova.example/cast",
    });
    vi.advanceTimersByTime(2000);
    // Strict effect replay retains the ref and must not duplicate the event.
    cleanup?.();
    effects.capture();
    expect(posthog.capture).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops polling after one second if initialization never finishes", () => {
    const effects = mountEffects();
    effects.capture();
    vi.advanceTimersByTime(1000);
    expect(vi.getTimerCount()).toBe(0);
    posthog.__loaded = true;
    vi.advanceTimersByTime(1000);
    expect(posthog.capture).not.toHaveBeenCalled();
  });

  it("cancels a pending pageview on unmount", () => {
    const cleanup = mountEffects().capture();
    cleanup?.();
    posthog.__loaded = true;
    vi.advanceTimersByTime(1000);
    expect(posthog.capture).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels stale route retries and captures only the current route", () => {
    const effects = mountEffects();
    const cleanup = effects.capture();
    cleanup?.();
    route.pathname = "/appliance";
    route.query = "view=tv";
    effects.renderPageview()();
    effects.renderInitialize()();
    vi.advanceTimersByTime(1000);
    expect(posthog.capture).toHaveBeenCalledExactlyOnceWith("$pageview", {
      $current_url: "https://nova.example/appliance?view=tv",
    });
  });

  it("dedupes equivalent routes but tracks query changes and returning to /cast", () => {
    route.pathname = "/";
    const effects = mountEffects();
    effects.capture();
    effects.initialize();
    route.pathname = "/cast";
    effects.renderInitialize()();
    effects.renderPageview()();
    effects.renderPageview()(); // New searchParams object, same URL.
    expect(posthog.capture).toHaveBeenCalledTimes(1);
    route.query = "view=tv";
    effects.renderPageview()();
    expect(posthog.capture).toHaveBeenCalledTimes(2);
    route.pathname = "/connect-local";
    effects.renderPageview()();
    expect(posthog.capture).toHaveBeenCalledTimes(2);
    route.pathname = "/cast";
    effects.renderPageview()();
    expect(posthog.capture).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("PostHog privacy", () => {
  it.each(["/", "/connect-local", "/preview/fixture"])(
    "never initializes or captures on a direct %s load",
    (pathname) => {
      route.pathname = pathname;
      const effects = mountEffects();
      effects.capture();
      effects.initialize();
      effects.renderInitialize()();
      vi.advanceTimersByTime(1000);
      expect(posthog.init).not.toHaveBeenCalled();
      expect(posthog.capture).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["/cast", "/appliance", "/cast/nested", "/appliance/nested"])(
    "initializes lazily once when navigating from /connect-local to %s",
    (pathname) => {
      route.pathname = "/connect-local";
      const effects = mountEffects();
      effects.capture();
      effects.initialize();
      expect(posthog.init).not.toHaveBeenCalled();

      route.pathname = pathname;
      const cleanup = effects.renderPageview()();
      expect(posthog.capture).not.toHaveBeenCalled();
      effects.renderInitialize()();
      vi.advanceTimersByTime(50);
      expect(posthog.init).toHaveBeenCalledTimes(1);
      expect(posthog.capture).toHaveBeenCalledExactlyOnceWith("$pageview", {
        $current_url: "https://nova.example" + pathname,
      });

      cleanup?.();
      route.pathname = "/preview/fixture";
      effects.renderPageview()();
      effects.renderInitialize()();
      route.pathname = "/appliance";
      effects.renderInitialize()();
      effects.renderInitialize()();
      expect(posthog.init).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    ["http://localhost:3100", "localhost"],
    ["http://127.0.0.1:3110", "127.0.0.1"],
    ["http://[::1]:3100", "::1"],
  ])(
    "never initializes or captures on local host %s even if SDK loaded",
    (origin, hostname) => {
      vi.stubGlobal("window", {
        origin,
        location: { hash: "#fixture-fragment", hostname },
      });
      const effects = mountEffects();
      posthog.__loaded = true;
      effects.capture();
      effects.initialize();
      effects.renderInitialize()();
      vi.advanceTimersByTime(1000);
      expect(posthog.init).not.toHaveBeenCalled();
      expect(posthog.capture).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("reads all supported DNT properties", () => {
    expect(getDnt({ doNotTrack: "1" }, {})).toBe("1");
    expect(getDnt({}, { doNotTrack: "1" })).toBe("1");
    expect(getDnt({ msDoNotTrack: "1" }, {})).toBe("1");
    expect(getDnt({ doNotTrack: "0" }, {})).toBe("0");
  });

  it.each(["1", "yes", "true"])(
    "does not init, poll or capture with DNT %s",
    (dnt) => {
      vi.stubGlobal("navigator", { doNotTrack: dnt });
      const effects = mountEffects();
      effects.capture();
      effects.initialize();
      posthog.__loaded = true;
      effects.capture();
      vi.advanceTimersByTime(1000);
      expect(posthog.init).not.toHaveBeenCalled();
      expect(posthog.capture).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("honors DNT enabled while waiting for init", () => {
    const effects = mountEffects();
    effects.capture();
    effects.initialize();
    vi.stubGlobal("navigator", { doNotTrack: "1" });
    vi.advanceTimersByTime(1000);
    expect(posthog.capture).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("disables remote capture features and strips fragments from both URL properties", () => {
    const effects = mountEffects();
    effects.initialize();
    effects.initialize();
    expect(posthog.init).toHaveBeenCalledTimes(1);
    const options = vi.mocked(posthog.init).mock.calls[0][1]!;
    expect(options).toMatchObject({
      api_host: "https://us.i.posthog.com",
      person_profiles: "identified_only",
      opt_out_useragent_filter: true,
      disable_session_recording: true,
      disable_capture_url_hashes: true,
      autocapture: false,
      enable_heatmaps: false,
      capture_dead_clicks: false,
      capture_performance: false,
      capture_exceptions: false,
      capture_pageleave: false,
      capture_pageview: false,
      advanced_disable_feature_flags: true,
      advanced_disable_flags: true,
      disable_surveys: true,
      disable_product_tours: true,
    });
    expect(options).not.toHaveProperty("advanced_disable_decide");
    const properties = {
      $current_url: "https://nova.example/cast?view=tv#fixture-fragment",
      $session_entry_url: "https://nova.example/connect-local#fixture.approval",
    };
    expect(options.sanitize_properties!(properties, "$pageview")).toEqual({
      $current_url: "https://nova.example/cast?view=tv",
      $session_entry_url: "https://nova.example/connect-local",
    });
  });
});
