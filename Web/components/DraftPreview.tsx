"use client";
import { useEffect, useRef, useState } from "react";
import { ComponentFrame } from "./ComponentFrame";
import { Cube } from "./Cube";
import { componentSchema, type Component, type JSONObject } from "@/lib/canvas";
import type { Draft } from "@/lib/drafts";

export function DraftPreview() {
  const [draft, setDraft] = useState<Pick<
    Draft,
    "draftID" | "version" | "expiresAt" | "component" | "display"
  > | null>(null);
  const [component, setComponent] = useState<Component | null>(null);
  const scratch = useRef<Component | null>(null);
  const [revision, setRevision] = useState(0);
  const revisionRef = useRef(0);
  const [painted, setPainted] = useState(false);
  const [failure, setFailure] = useState("");
  const [size, setSize] = useState({ width: 1, height: 1, dpr: 1 });
  // Survives React strict-effect replay, but never persists in browser storage.
  const capability = useRef("");
  const [linkVersion, setLinkVersion] = useState(0);
  useEffect(() => {
    // Opening a newer /preview#... in the same tab is a same-document
    // navigation. Reset scratch state and fetch that version explicitly.
    const changed = () => {
      capability.current = location.hash.slice(1);
      setComponent(null);
      scratch.current = null;
      setDraft(null);
      setPainted(false);
      setFailure("");
      revisionRef.current = 0;
      setRevision(0);
      setLinkVersion((v) => v + 1);
    };
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  useEffect(() => {
    capability.current ||= window.location.hash.slice(1);
    history.replaceState(null, "", "/preview");
    const resize = () =>
      setSize({
        width: innerWidth,
        height: Math.max(1, innerHeight - 72),
        dpr: devicePixelRatio,
      });
    resize();
    window.addEventListener("resize", resize);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let initialized = false;
    const clear = (message: string) => {
      setFailure(message);
      setComponent(null);
      scratch.current = null;
    };
    const poll = async () => {
      try {
        if (!capability.current)
          throw Error(
            "Open the complete private preview link returned by Canvas.",
          );
        const response = await fetch("/control/draft-preview", {
          method: "POST",
          headers: { Authorization: "Bearer " + capability.current },
          cache: "no-store",
          signal: controller.signal,
        });
        const payload = await response.json();
        if (payload.error?.code === "busy") {
          timer = setTimeout(poll, 1000);
          return;
        }
        if (!response.ok || !payload.ok)
          throw Error(payload.error?.message || "Preview unavailable.");
        const value = payload.result;
        const c = componentSchema.parse(value.component);
        if (!initialized) {
          initialized = true;
          setDraft(value);
          scratch.current = c;
          setComponent(c);
          expiry = setTimeout(
            () => {
              controller.abort();
              clearTimeout(timer);
              clear("This preview expired. Request a new draft.");
            },
            Math.max(0, value.expiresAt - Date.now()),
          );
        }
        timer = setTimeout(poll, 10000);
      } catch (e) {
        if (!controller.signal.aborted) clear((e as Error).message);
      }
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearTimeout(expiry);
      window.removeEventListener("resize", resize);
    };
  }, [linkVersion]);
  const save = (value: JSONObject, expected: number) => {
    const c = scratch.current;
    if (!c || c.stateRevision !== expected)
      throw Error("Preview state changed.");
    const next = {
      ...c,
      state: structuredClone(value),
      stateRevision: expected + 1,
    };
    scratch.current = next;
    setComponent(next);
    setRevision(++revisionRef.current);
    return next.stateRevision;
  };
  const target = draft?.display.container;
  const scale = target
    ? Math.min(
        1,
        size.width / Math.max(1, target.width),
        size.height / Math.max(1, target.height),
      )
    : 1;
  return (
    <main className="draft-preview">
      <header className="preview-toolbar">
        <strong>
          Private preview{draft ? ` · version ${draft.version}` : ""}
        </strong>
        <span role="status">
          {failure ||
            (painted ? "Ready for review · not published" : "Loading preview")}
        </span>
        {draft && (
          <small>
            {target?.width} × {target?.height} CSS px · target DPR{" "}
            {draft.display.devicePixelRatio} · browser DPR {size.dpr} · scale{" "}
            {Math.round(scale * 100)}%
          </small>
        )}
      </header>
      {component && target && (
        <div
          className="preview-stage"
          style={{
            width: target.width,
            height: target.height,
            transform: `scale(${scale})`,
          }}
        >
          <ComponentFrame
            component={component}
            revision={revision}
            onPaint={() => setPainted(true)}
            onError={(message) => {
              setFailure(message);
              setPainted(false);
            }}
            onSave={save}
            onNavigate={() => {}}
            onFullscreen={() => {}}
          />
        </div>
      )}
      {!painted && !failure && (
        <div className="preview-wait">
          <Cube />
        </div>
      )}
      {failure && (
        <p className="preview-error" role="alert">
          {failure}
        </p>
      )}
    </main>
  );
}
