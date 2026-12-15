"use client";
import { useEffect, useRef, useState } from "react";
import { browserProof } from "./browser-proof";
import {
  CAST_NAMESPACE,
  CAST_SENDER_URL,
  desktopChrome,
  readTVState,
  type CastContext,
  type CastSession,
  type TVState,
} from "./cast";

export function useCast() {
  const [canMirrorTab, setCanMirrorTab] = useState(false);
  const [available, setAvailable] = useState(false);
  const [device, setDevice] = useState("");
  const [state, setState] = useState<TVState | null>(null);
  const [notice, setNotice] = useState("");
  const [opening, setOpening] = useState(false);
  const context = useRef<CastContext | null>(null);
  useEffect(() => {
    const isDesktopChrome = desktopChrome(navigator);
    setCanMirrorTab(isDesktopChrome);
    if (!window.isSecureContext || !isDesktopChrome) return;
    let disposed = false;
    let session: CastSession | null = null;
    let pending = false;
    let cleanup = () => {};
    const controller = new AbortController();
    const message = async (_: string, raw: string) => {
      if (disposed || raw.length > 2048) return;
      let value;
      try {
        value = JSON.parse(raw);
      } catch {
        return;
      }
      const update = readTVState(value, location.origin);
      if (update) {
        setState(update);
        return;
      }
      if (
        value?.type !== "authorize" ||
        !/^[a-f0-9-]{36}$/.test(value.requestID) ||
        pending ||
        !session
      )
        return;
      pending = true;
      const target = session;
      try {
        const proof = await browserProof(controller.signal);
        const response = await fetch("/control/cast-ticket", {
          method: "POST",
          signal: controller.signal,
          headers: proof ? { "X-Nova-Browser-Token": proof } : {},
        });
        if (!response.ok) throw Error();
        const { ticket } = await response.json();
        if (!disposed && target === session)
          await target.sendMessage(CAST_NAMESPACE, {
            type: "authorized",
            requestID: value.requestID,
            ticket,
          });
      } catch {
        if (!disposed)
          setNotice(
            "TV connection could not start. Stop casting and try again.",
          );
      } finally {
        pending = false;
      }
    };
    const initialize = (ok: boolean) => {
      if (
        disposed ||
        !ok ||
        !/^[a-fA-F0-9]{8}$/.test(appID) ||
        !window.cast?.framework.CastContext
      )
        return;
      const sdk = window.cast.framework;
      const c = sdk.CastContext.getInstance();
      context.current = c;
      const sync = () => {
        const castState = c.getCastState();
        setAvailable(
          ["NOT_CONNECTED", "CONNECTING", "CONNECTED"].includes(castState),
        );
        const current = c.getCurrentSession();
        if (current === session) return;
        session?.removeMessageListener(CAST_NAMESPACE, message);
        session = current;
        setState(null);
        setDevice(current?.getCastDevice().friendlyName || "");
        if (current) {
          current.addMessageListener(CAST_NAMESPACE, message);
          void current
            .sendMessage(CAST_NAMESPACE, { type: "hello" })
            .catch(() => {});
        }
      };
      c.addEventListener(sdk.CastContextEventType.CAST_STATE_CHANGED, sync);
      c.addEventListener(sdk.CastContextEventType.SESSION_STATE_CHANGED, sync);
      cleanup = () => {
        c.removeEventListener(
          sdk.CastContextEventType.CAST_STATE_CHANGED,
          sync,
        );
        c.removeEventListener(
          sdk.CastContextEventType.SESSION_STATE_CHANGED,
          sync,
        );
        session?.removeMessageListener(CAST_NAMESPACE, message);
      };
      c.setOptions({
        receiverApplicationId: appID,
        autoJoinPolicy:
          window.chrome?.cast?.AutoJoinPolicy.TAB_AND_ORIGIN_SCOPED,
        resumeSavedSession: true,
      });
      sync();
    };
    let appID = "";
    const priorCallback = window.__onGCastApiAvailable;
    window.__onGCastApiAvailable = initialize;
    void (async () => {
      try {
        const r = await fetch("/control/cast-config", {
          signal: controller.signal,
        });
        if (!r.ok) return;
        appID = (await r.json()).appID;
        if (disposed || !/^[a-fA-F0-9]{8}$/.test(appID)) return;
        if (window.cast?.framework.CastContext) initialize(true);
        else if (!document.querySelector("script[data-nova-cast]")) {
          const script = document.createElement("script");
          script.src = CAST_SENDER_URL;
          script.dataset.novaCast = "true";
          script.async = true;
          script.onerror = () => {
            script.remove();
            setAvailable(false);
          };
          document.head.appendChild(script);
        }
      } catch {
        /* Optional integration: leave the normal screen available. */
      }
    })();
    return () => {
      disposed = true;
      controller.abort();
      cleanup();
      context.current = null;
      window.__onGCastApiAvailable = priorCallback;
    };
  }, []);
  const start = async () => {
    if (!available || !context.current || opening) return;
    setOpening(true);
    setNotice("");
    try {
      // Invoke synchronously from the click, before any await, to retain activation.
      await context.current.requestSession();
    } catch (error) {
      const code =
        typeof error === "string" ? error : (error as { code?: string })?.code;
      if (code !== "cancel")
        setNotice("Could not connect to the TV. Try casting again.");
    } finally {
      setOpening(false);
    }
  };
  return {
    canMirrorTab,
    available,
    device,
    state,
    notice,
    opening,
    start,
    stop: () => context.current?.endCurrentSession(true),
  };
}
