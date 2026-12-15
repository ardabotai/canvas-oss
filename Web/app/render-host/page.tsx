"use client";
import { useEffect, useRef, useState } from "react";
import { ComponentFrame, type FrameHandle } from "@/components/ComponentFrame";
import {
  componentSchema,
  validateComponent,
  type Component,
  type JSONObject,
} from "@/lib/canvas";
import { renderSocket, send, sender } from "@/lib/render-transport";

type Scene = {
  component: Component;
  candidate: boolean;
  revision: number;
  width: number;
  height: number;
  epoch: number;
};
type TabTrack = MediaStreamTrack & {
  getCaptureHandle?: () => { handle: string; origin: string } | null;
};
type TabDevices = MediaDevices & {
  setCaptureHandleConfig?: (options: object) => void;
};
export default function RenderHost() {
  const [step, setStep] = useState("joining"),
    [pin, setPin] = useState(""),
    [scene, setScene] = useState<Scene>();
  const [size, setSize] = useState([0, 0]);
  const link = useRef<WebSocket | null>(null),
    capture = useRef<MediaStream | null>(null);
  const output = useRef<ReturnType<typeof sender> | null>(null);
  const started = useRef(false);
  const frame = useRef<FrameHandle>(null),
    handle = useRef(""),
    key = useRef("");
  const pending = useRef(
    new Map<string, { resolve: (v: number) => void; reject: () => void }>(),
  );
  const notify = (message: object) => {
    if (link.current) send(link.current, message);
  };
  const fail = (reason: string) => {
    output.current?.stop();
    output.current = null;
    capture.current?.getTracks().forEach((track) => track.stop());
    capture.current = null;
    link.current?.close();
    link.current = null;
    pending.current.forEach((job) => job.reject());
    pending.current.clear();
    setScene(undefined);
    setPin("");
    setStep(reason);
  };
  useEffect(() => {
    const devices = navigator.mediaDevices as TabDevices | undefined;
    if (!devices?.setCaptureHandleConfig || !devices.getDisplayMedia) {
      setStep("open the link in desktop chrome to share only this tab.");
      return;
    }
    key.current ||= location.hash.slice(1);
    history.replaceState(null, "", location.pathname);
    if (!/^[a-zA-Z0-9_-]{43}$/.test(key.current)) {
      setStep("open the private link from your canvas screen.");
      return;
    }
    handle.current = crypto.randomUUID();
    devices.setCaptureHandleConfig({
      handle: handle.current,
      exposeOrigin: true,
      permittedOrigins: [location.origin],
    });
    const ws = (link.current = renderSocket());
    ws.onopen = () => send(ws, { role: "host", key: key.current });
    ws.onclose = () => {
      if (link.current === ws)
        fail("connection closed. request a new link on the screen.");
    };
    const resize = () => setSize([innerWidth, innerHeight]);
    resize();
    const exit = () => fail("stream ended.");
    window.addEventListener("resize", resize);
    window.addEventListener("pagehide", exit);
    let current: Scene | undefined;
    ws.onmessage = async (event) => {
      if (link.current !== ws) return;
      try {
        const m = JSON.parse(event.data);
        if (m.type === "verify") {
          setPin(m.pin);
          setStep("verify");
          return;
        }
        if (m.type === "approved") {
          setPin("");
          setStep("approved");
          return;
        }
        if (!capture.current) return;
        if (m.type === "render") {
          const component = componentSchema.parse(m.component);
          validateComponent(component);
          if (
            ![m.width, m.height].every(
              (n) => Number.isFinite(n) && n > 0 && n <= 8192,
            ) ||
            !Number.isSafeInteger(m.revision)
          )
            throw Error();
          current = {
            component,
            candidate: m.candidate === true,
            revision: m.revision,
            width: m.width,
            height: m.height,
            epoch: m.epoch,
          };
          setScene(current);
        }
        if (m.type === "answer") output.current?.answer(m.sdp);
        if (m.type === "fallback") output.current?.fallback();
        if (m.type === "saved") {
          const job = pending.current.get(m.id);
          pending.current.delete(m.id);
          if (job)
            Number.isInteger(m.value) ? job.resolve(m.value) : job.reject();
        }
        if (m.type === "script" || m.type === "click") {
          if (
            !current ||
            !frame.current ||
            m.componentID !== current.component.id ||
            m.version !== current.component.version ||
            m.epoch !== current.epoch
          ) {
            if (m.type === "script")
              notify({ type: "result", id: m.id, error: "inactive_component" });
            return;
          }
          let script = m.script;
          if (m.type === "click") {
            if (
              ![m.x, m.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)
            )
              return;
            const scale = Math.min(
              innerWidth / current.width,
              innerHeight / current.height,
            );
            const x =
              (m.x * innerWidth - innerWidth / 2) / scale + current.width / 2;
            const y =
              (m.y * innerHeight - innerHeight / 2) / scale +
              current.height / 2;
            script =
              "document.elementFromPoint(" +
              x +
              "," +
              y +
              ")?.click();return null";
          }
          try {
            const value = await frame.current.execute(script);
            if (m.type === "script")
              send(ws, { type: "result", id: m.id, value });
          } catch (error) {
            if (m.type !== "script") return;
            // Forward only known frame errors, never host exceptions or stacks.
            const known =
              error instanceof Error &&
              "code" in error &&
              error.code === "script_error";
            send(ws, {
              type: "result",
              id: m.id,
              error: known ? "script_error" : "script_timeout",
              message: known ? error.message.slice(0, 1000) : undefined,
            });
          }
        }
      } catch {
        fail("rendering failed. return to the screen to try again.");
      }
    };
    return () => {
      window.removeEventListener("resize", resize);
      window.removeEventListener("pagehide", exit);
      ws.onclose = null;
      ws.close();
      output.current?.stop();
      capture.current?.getTracks().forEach((track) => track.stop());
    };
  }, []);
  useEffect(() => {
    if (!scene) return;
    let previous = "";
    const report = () => {
      const slots = Array.from(
        document.querySelectorAll<HTMLIFrameElement>("iframe.media-player"),
        (el) => ({
          mediaSlot: el.dataset.mediaSlot,
          playback: el.dataset.playback || "unknown",
        }),
      );
      const value = JSON.stringify(slots);
      if (previous !== value) {
        notify({
          type: "media",
          componentID: scene.component.id,
          version: scene.component.version,
          epoch: scene.epoch,
          slots,
        });
        previous = value;
      }
    };
    report();
    const timer = setInterval(report, 1000);
    return () => clearInterval(timer);
  }, [scene]);
  async function start() {
    const ws = link.current;
    if (!ws) return;
    setStep("choose this tab in chrome…");
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        preferCurrentTab: true,
        surfaceSwitching: "exclude",
        systemAudio: "exclude",
        video: {
          displaySurface: "browser",
          frameRate: { max: 30 },
          width: { max: 1920 },
          height: { max: 1080 },
        },
        audio: true,
      } as DisplayMediaStreamOptions);
      if (link.current !== ws) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      capture.current = stream;
      const track = stream.getVideoTracks()[0] as TabTrack;
      // Refuse the entire desktop, windows and other tabs even if selected in the chooser.
      const sameTab = () => {
        const identity = track.getCaptureHandle?.();
        return (
          track.getSettings().displaySurface === "browser" &&
          identity?.origin === location.origin &&
          identity.handle === handle.current
        );
      };
      if (!sameTab()) {
        fail("only the canvas host tab can be shared. request a new link.");
        return;
      }
      track.addEventListener("capturehandlechange", () => {
        if (!sameTab()) fail("sharing stopped.");
      });
      track.onended = () => fail("sharing stopped.");
      output.current = sender(ws, stream);
      setStep("waiting for the screen…");
      send(ws, { type: "ready" });
    } catch {
      fail(
        "could not share this tab. check chrome permissions and request a new link.",
      );
    }
  }
  const save = (value: JSONObject, expected: number) =>
    new Promise<number>((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        pending.current.delete(id);
        reject(Error("save timed out"));
      }, 6000);
      pending.current.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: () => {
          clearTimeout(timer);
          reject(Error("state changed"));
        },
      });
      notify({
        type: "save",
        id,
        value,
        expected,
        componentID: scene?.component.id,
        version: scene?.component.version,
        epoch: scene?.epoch,
      });
    });
  if (!scene)
    return (
      <main className="render-host">
        <div>
          <img src="/brand/canvas/logo-light.svg" alt="canvas" width="150" />
          {step === "verify" ? (
            <>
              <h1>confirm this computer</h1>
              <p>enter this code on your original screen.</p>
              <strong>{pin}</strong>
            </>
          ) : step === "approved" ? (
            <>
              <h1>render on this computer</h1>
              <p>
                choose this tab only. include tab audio if needed. leave it open
                while streaming. use chrome’s stop sharing button to end.
              </p>
              <button onClick={start}>share this tab</button>
            </>
          ) : (
            <p role="status">{step}</p>
          )}
        </div>
      </main>
    );
  return (
    <>
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: "50%",
          width: scene.width,
          height: scene.height,
          transform:
            "translate(-50%,-50%) scale(" +
            Math.min(size[0] / scene.width, size[1] / scene.height) +
            ")",
        }}
      >
        <ComponentFrame
          key={[scene.component.id, scene.component.version, scene.epoch].join(
            ":",
          )}
          ref={frame}
          component={scene.component}
          candidate={scene.candidate}
          revision={scene.revision}
          onPaint={(revision) => {
            notify({
              type: "paint",
              revision,
              candidate: scene.candidate,
              componentID: scene.component.id,
              version: scene.component.version,
              epoch: scene.epoch,
            });
            if (output.current && !started.current) {
              started.current = true;
              void output.current.start();
            }
          }}
          onDiagnostic={(level, message) =>
            notify({
              type: "diagnostic",
              componentID: scene.component.id,
              version: scene.component.version,
              epoch: scene.epoch,
              level,
              message,
            })
          }
          onError={() =>
            notify({
              type: "error",
              componentID: scene.component.id,
              version: scene.component.version,
              epoch: scene.epoch,
            })
          }
          onSave={save}
          onNavigate={() => {}}
          onFullscreen={() => {}}
          chromeTips={false}
        />
      </div>
      <i className="render-pulse" aria-hidden="true" />
    </>
  );
}
