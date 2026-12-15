"use client";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { playerURL, observePlayer } from "@/lib/player-status";
import { mediaPlacements, type MediaPlacement } from "@/lib/media";
import { isJSONObject } from "../../Canvas/src/bridge";
import { artifactFor, type Component, type JSONObject } from "@/lib/canvas";
import {
  activeSlots,
  slotAsComponent,
  slotPlacements,
  type SlotPlacement,
} from "@/lib/slots";
import { chromeLabel } from "@/lib/display-idle";
import { diagnosticScript } from "@/lib/diagnostics";
import { rendererFrameHTML } from "@/lib/renderer-frame-csp";
let assets: Promise<{ html: string; wasm: ArrayBuffer }> | undefined;
function loadAssets() {
  return (assets ??= Promise.all(
    [
      "/renderer/frame.js",
      "/renderer/frame.css",
      "/renderer/esbuild.wasm",
      "/renderer/tokens.css",
    ].map(async (url) => {
      const r = await fetch(url);
      if (!r.ok)
        throw Error("Renderer could not load. Reload the frame to retry.");
      return url.endsWith(".wasm") ? r.arrayBuffer() : r.text();
    }),
  )
    .then(([js, css, wasm, tokens]) => ({
      wasm: wasm as ArrayBuffer,
      html: rendererFrameHTML({
        js: js as string,
        css: css as string,
        tokens: tokens as string,
        diagnosticScript,
      }),
    }))
    .catch((e) => {
      assets = undefined;
      throw e;
    }));
}
function Player({ player, tips }: { player: MediaPlacement; tips: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (frame.current) return observePlayer(frame.current);
  }, [player.src]);
  return (
    <iframe
      ref={frame}
      className="media-player"
      data-playback="unknown"
      data-media-slot={player.id}
      {...chromeLabel(player.title, tips)}
      src={playerURL(player.src, location.origin)}
      sandbox="allow-scripts allow-same-origin allow-presentation"
      allow="autoplay; encrypted-media; fullscreen; picture-in-picture; camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
      allowFullScreen
      referrerPolicy="origin"
      style={{
        position: "absolute",
        left: player.x - player.clip.x,
        top: player.y - player.clip.y,
        width: player.width,
        height: player.height,
        border: 0,
      }}
    />
  );
}

export type FrameHandle = { execute: (script: string) => Promise<unknown> };
type Props = {
  component: Component;
  revision: number;
  candidate?: boolean;
  onPaint: (revision: number) => void;
  onError: (message: string) => void;
  onDiagnostic?: (level: string, message: string) => void;
  onSave: (value: JSONObject, expected: number) => number | Promise<number>;
  onNavigate: (direction: string) => void;
  onActivity?: () => void;
  onFullscreen: () => void;
  chromeTips?: boolean;
  readOnly?: boolean;
};
/** Matches the connection service's 6s script deadline minus delivery margin. */
const SCRIPT_DEADLINE_MS = 5000;
const scriptTimeout = () =>
  Object.assign(
    Error(
      "Script deadline exceeded. Effects may have occurred and may continue. Reload this frame before another script.",
    ),
    { code: "script_timeout" },
  );
export const ComponentFrame = forwardRef<FrameHandle, Props>(
  function ComponentFrameImpl(props, ref) {
    const iframe = useRef<HTMLIFrameElement>(null),
      latest = useRef(props);
    latest.current = props;
    const [html, setHTML] = useState("");
    const [regions, setRegions] = useState<SlotPlacement[]>([]);
    const paintedRegions = useRef(new Map<string, number>());
    const parentPaint = useRef(-1);
    const reportPaint = () => {
      const p = latest.current;
      if (
        parentPaint.current === p.revision &&
        activeSlots(p.component).every(
          ([name]) => paintedRegions.current.get(name) === p.revision,
        )
      )
        p.onPaint(p.revision);
    };
    const [players, setPlayers] = useState<MediaPlacement[]>([]);
    const scripts = useRef(
      new Map<
        string,
        {
          resolve: (v: unknown) => void;
          reject: (e: Error) => void;
          timer: ReturnType<typeof setTimeout>;
          deadline: number;
        }
      >(),
    );
    const send = (type: string, payload: unknown) =>
      iframe.current?.contentWindow?.postMessage(
        { nova: true, type, payload },
        "*",
      );
    const payload = () => {
      const { component: c, revision } = latest.current;
      return {
        artifact: artifactFor(c),
        slotNames: activeSlots(c).map(([name]) => name),
        instanceID: c.id,
        sceneRevision: revision,
        params: {},
        state: { revision: c.stateRevision, value: c.state },
        data: { ...c.data, now: Date.now() },
        active: true,
      };
    };
    useImperativeHandle(ref, () => ({
      execute: (script) =>
        new Promise((resolve, reject) => {
          const id = crypto.randomUUID();
          const timer = setTimeout(() => {
            scripts.current.delete(id);
            reject(scriptTimeout());
          }, SCRIPT_DEADLINE_MS);
          scripts.current.set(id, {
            resolve,
            reject,
            timer,
            deadline: performance.now() + SCRIPT_DEADLINE_MS,
          });
          send("script", { id, script });
        }),
    }));
    useEffect(() => {
      send("update", payload());
    }, [props.component, props.revision]);
    useEffect(() => {
      let disposed = false,
        ready = false,
        painted = false,
        wasm: ArrayBuffer | undefined;
      const timeout = setTimeout(() => {
        if (!painted && !disposed)
          latest.current.onError(
            "Component did not finish rendering. The previous version has been kept.",
          );
      }, 20000);
      let diagnosticWindow = 0,
        diagnosticCount = 0;
      const receive = async (event: MessageEvent) => {
        if (
          disposed ||
          event.source !== iframe.current?.contentWindow ||
          event.origin !== "null" ||
          !event.data?.nova
        )
          return;
        const m = event.data.message,
          p = m?.payload,
          { component: c, revision } = latest.current;
        if (m?.type === "diagnostic") {
          const now = Date.now();
          if (now - diagnosticWindow >= 1000) {
            diagnosticWindow = now;
            diagnosticCount = 0;
          }
          if (++diagnosticCount > 20) return;
          if (
            ["log", "info", "warn", "error", "debug"].includes(p?.level) &&
            typeof p?.message === "string"
          )
            latest.current.onDiagnostic?.(p.level, p.message.slice(0, 2000));
          return;
        }
        if (m?.type === "ready" && wasm && !ready) {
          ready = true;
          iframe.current?.contentWindow?.postMessage(
            {
              nova: true,
              type: "init",
              wasm,
              format: c.format,
              payload: payload(),
            },
            "*",
          );
          return;
        }
        if (m?.type === "slot.layout") {
          if (
            p?.instanceID !== c.id ||
            p.definitionVersion !== c.version ||
            p.sceneRevision !== revision
          )
            return;
          const next = slotPlacements(
            p.slots,
            c,
            iframe.current?.clientWidth ?? 0,
            iframe.current?.clientHeight ?? 0,
          );
          setRegions((old) =>
            JSON.stringify(old) === JSON.stringify(next) ? old : next,
          );
          return;
        }
        if (m?.type === "media.layout") {
          if (
            p?.instanceID !== c.id ||
            p.artifactID !== c.id ||
            p.definitionVersion !== c.version
          )
            return;
          const element = iframe.current;
          setPlayers(
            mediaPlacements(
              p.players,
              element?.clientWidth ?? 0,
              element?.clientHeight ?? 0,
            ),
          );
          return;
        }
        if (m?.type === "script.result") {
          const s = scripts.current.get(p?.id);
          if (s) {
            clearTimeout(s.timer);
            scripts.current.delete(p.id);
            // A script that blocks the shared event loop past its deadline can
            // deliver its result before the deadline timer gets to run. The
            // agent side has already been told the outcome is unknown, so a
            // late result must still latch as a timeout, never as success.
            if (performance.now() > s.deadline) s.reject(scriptTimeout());
            else if (p.error)
              s.reject(
                Object.assign(Error(String(p.error).slice(0, 1000)), {
                  code: "script_error",
                }),
              );
            else {
              try {
                const encoded = JSON.stringify(p.value ?? null);
                if (encoded.length > 32000) throw Error();
                s.resolve(JSON.parse(encoded));
              } catch {
                s.reject(
                  Object.assign(Error("Script result must be bounded JSON."), {
                    code: "script_error",
                  }),
                );
              }
            }
          }
          return;
        }
        if (m?.type === "input.activity") {
          if (!latest.current.candidate) latest.current.onActivity?.();
          return;
        }
        if (m?.type === "input.fullscreen") {
          // A frame message alone never authorizes fullscreen. Require the
          // browser's current user activation from a physical key/click.
          if (!latest.current.candidate && navigator.userActivation?.isActive)
            latest.current.onFullscreen();
          return;
        }
        if (m?.type === "input.navigation") {
          if (!latest.current.candidate) latest.current.onNavigate(p?.action);
          return;
        }
        if (!p || p.instanceID !== c.id) return;
        if (
          m.type === "render.receipt" &&
          p.sceneRevision === revision &&
          p.artifactID === c.id
        ) {
          if (p.status === "paint") {
            painted = true;
            clearTimeout(timeout);
            parentPaint.current = revision;
            reportPaint();
          }
          if (p.status === "error") {
            clearTimeout(timeout);
            latest.current.onError(
              typeof p.message === "string"
                ? p.message.slice(0, 1000)
                : "Component failed to render.",
            );
          }
        }
        if (m.type === "state.update") {
          if (typeof p.requestID !== "string" || p.requestID.length > 160)
            return;
          try {
            if (
              latest.current.readOnly ||
              latest.current.candidate ||
              p.artifactID !== c.id ||
              p.definitionVersion !== c.version ||
              p.sceneRevision !== revision ||
              p.expectedRevision !== c.stateRevision ||
              !isJSONObject(p.value)
            )
              throw Error(
                "State is stale or the component is still validating.",
              );
            const savedRevision = await latest.current.onSave(
              p.value,
              p.expectedRevision,
            );
            if (disposed) return;
            send("ack", {
              requestID: p.requestID,
              revision: savedRevision,
              value: p.value,
            });
          } catch (e) {
            send("ack", {
              requestID: p.requestID,
              error: e instanceof Error ? e.message : "State could not save.",
            });
          }
        }
      };
      window.addEventListener("message", receive);
      setPlayers([]);
      void loadAssets()
        .then((bundle) => {
          if (!disposed) {
            wasm = bundle.wasm;
            setHTML(bundle.html);
          }
        })
        .catch((e) => {
          if (!disposed) latest.current.onError(e.message);
        });
      const clock = setInterval(() => {
        if (ready && painted && !latest.current.candidate)
          send("update", payload());
      }, 1000);
      const pending = scripts.current;
      return () => {
        disposed = true;
        clearTimeout(timeout);
        clearInterval(clock);
        window.removeEventListener("message", receive);
        for (const s of pending.values()) {
          clearTimeout(s.timer);
          s.reject(
            Object.assign(
              Error("Frame disconnected; execution outcome is unknown."),
              { code: "unknown_outcome" },
            ),
          );
        }
        pending.clear();
      };
    }, [props.component.id, props.component.version]);
    return (
      <div
        className="component-surface"
        data-component-id={props.component.id}
        data-component-version={props.component.version}
        data-candidate={props.candidate ? "true" : "false"}
      >
        <iframe
          ref={iframe}
          className="component-frame"
          {...chromeLabel(props.component.title, props.chromeTips !== false)}
          tabIndex={props.readOnly ? -1 : undefined}
          sandbox="allow-scripts"
          allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
          referrerPolicy="no-referrer"
          srcDoc={html || undefined}
        />
        {regions.map((region) => {
          const slot = props.component.slots?.[region.name];
          if (!slot) return null;
          return (
            <div
              key={region.name}
              data-slot={region.name}
              style={{
                position: "absolute",
                left: region.x,
                top: region.y,
                width: region.width,
                height: region.height,
                overflow: "hidden",
                background: "#080808",
              }}
            >
              <ComponentFrame
                key={`${slot.id}:${slot.version}`}
                component={{
                  ...slotAsComponent(slot),
                  data: { ...props.component.data, ...slot.data },
                }}
                revision={props.revision}
                candidate={props.candidate}
                readOnly
                onPaint={(revision) => {
                  paintedRegions.current.set(region.name, revision);
                  reportPaint();
                }}
                onError={props.onError}
                onSave={() => {
                  throw Error(
                    "Slot state is read-only; update its data instead.",
                  );
                }}
                onNavigate={props.onNavigate}
                onActivity={props.onActivity}
                onFullscreen={props.onFullscreen}
                chromeTips={props.chromeTips}
              />
            </div>
          );
        })}
        {!props.readOnly &&
          !props.candidate &&
          players.map((player) => (
            <div
              key={player.id}
              className="media-slot"
              style={{
                left: player.clip.x,
                top: player.clip.y,
                width: player.clip.width,
                height: player.clip.height,
              }}
            >
              <Player
                key={player.src}
                player={player}
                tips={props.chromeTips !== false}
              />
            </div>
          ))}
      </div>
    );
  },
);
