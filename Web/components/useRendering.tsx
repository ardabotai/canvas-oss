"use client";
import { useEffect, useRef, useState } from "react";
import { playbackStates } from "@/lib/player-status";
import { isJSONObject } from "../../Canvas/src/bridge";
import type { Component, JSONObject } from "@/lib/canvas";
import { receiver, renderSocket, send, webm } from "@/lib/render-transport";

type Mode = "auto" | "direct" | "stream";
type Phase =
  | "direct"
  | "connecting"
  | "invite"
  | "verify"
  | "sharing"
  | "starting"
  | "live";
type Props = {
  enabled: boolean;
  owner: string;
  component?: Component;
  revision: number;
  epoch: number;
  candidate: boolean;
  save: (value: JSONObject, expected: number) => Promise<number>;
  error: (message: string) => void;
  diagnostic: (component: Component, level: string, message: string) => void;
  paint: (revision: number) => void;
  notice: (text: string) => void;
};
export function useRendering(props: Props) {
  const latest = useRef(props);
  latest.current = props;
  const [phase, setPhase] = useState<Phase>("direct"),
    [preference, setPreference] = useState<Mode>("auto");
  const [available, setAvailable] = useState(false),
    [open, setOpen] = useState(false),
    [invite, setInvite] = useState("");
  const [copied, setCopied] = useState(false),
    [sound, setSound] = useState(false),
    [transport, setTransport] = useState("");
  const [strain, setStrain] = useState(false),
    [dismissed, setDismissed] = useState(false);
  const media = useRef<{ mediaSlot: string; playback: string }[]>([]);
  const fps = useRef<number | null>(null);
  const ws = useRef<WebSocket | null>(null),
    video = useRef<HTMLVideoElement>(null),
    live = useRef(false);
  const cleanup = useRef<() => void>(() => {}),
    input = useRef<HTMLInputElement>(null);
  const pending = useRef(
    new Map<
      string,
      { resolve: (v: unknown) => void; reject: (error?: Error) => void }
    >(),
  );
  const boundOwner = useRef("");
  const active = phase === "starting" || phase === "live";
  const stop = (message?: string) => {
    const conn = ws.current;
    ws.current = null;
    conn?.close();
    live.current = false;
    cleanup.current();
    cleanup.current = () => {};
    pending.current.forEach((job) => job.reject());
    pending.current.clear();
    setPhase("direct");
    setInvite("");
    setOpen(false);
    setSound(false);
    setTransport("");
    setCopied(false);
    media.current = [];
    setPreference((previous) => (previous === "stream" ? "direct" : previous));
    if (message) latest.current.notice(message);
  };
  useEffect(() => {
    setAvailable(
      !!(window.RTCPeerConnection || window.MediaSource?.isTypeSupported(webm)),
    );
    const leave = () => stop();
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, []);
  useEffect(() => {
    if (
      !props.enabled ||
      !props.component ||
      (ws.current && props.owner !== boundOwner.current)
    )
      stop();
  }, [props.enabled, props.component?.id, props.owner]);
  useEffect(() => {
    fps.current = null;
    setStrain(false);
    setDismissed(false);
    if (
      !props.enabled ||
      !props.component ||
      active ||
      props.candidate ||
      preference !== "auto"
    )
      return;
    let start = performance.now(),
      count = 0,
      slow = 0,
      raf = 0;
    const sample = (t: number) => {
      count++;
      if (t - start >= 1000) {
        const valid =
          document.visibilityState === "visible" && t - start < 2000;
        fps.current = valid ? Math.round((1000 * count) / (t - start)) : null;
        slow = valid && fps.current! < 20 ? slow + 1 : 0;
        if (slow === 5) setStrain(true);
        if (!slow) setStrain(false);
        start = t;
        count = 0;
      }
      raf = requestAnimationFrame(sample);
    };
    raf = requestAnimationFrame(sample);
    return () => cancelAnimationFrame(raf);
  }, [
    props.enabled,
    props.component?.id,
    props.component?.version,
    props.candidate,
    active,
    preference,
  ]);
  function sync() {
    const { component, revision, epoch, candidate } = latest.current;
    if (component && ws.current && (!candidate || live.current))
      send(ws.current, {
        type: "render",
        component,
        revision,
        epoch,
        candidate,
        width: innerWidth,
        height: innerHeight,
      });
  }
  useEffect(() => {
    if (!active) return;
    sync();
    let timer: ReturnType<typeof setTimeout>;
    const resize = () => {
      clearTimeout(timer);
      timer = setTimeout(sync, 200);
    };
    window.addEventListener("resize", resize);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("resize", resize);
    };
  }, [active, props.component, props.revision, props.epoch, props.candidate]);
  const start = () => {
    if (
      ws.current ||
      !props.enabled ||
      !props.component ||
      !available ||
      !video.current
    )
      return;
    setOpen(true);
    setPhase("connecting");
    setPreference("stream");
    boundOwner.current = props.owner;
    const conn = (ws.current = renderSocket());
    const timeout = () =>
      stop("stream timed out. this screen is rendering locally.");
    let timer = setTimeout(timeout, 120000);
    let painted = -1,
      decoded = "";
    const activate = () => {
      if (
        !decoded ||
        painted !== latest.current.revision ||
        latest.current.candidate ||
        live.current ||
        ws.current !== conn
      )
        return;
      clearTimeout(timer);
      live.current = true;
      setTransport(decoded);
      setPhase("live");
      setOpen(false);
    };
    const playback = receiver(conn, video.current, (t) => {
      decoded = t;
      activate();
    });
    cleanup.current = () => {
      clearTimeout(timer);
      playback.stop();
    };
    conn.onopen = () => send(conn, { role: "screen", owner: props.owner });
    conn.onclose = () => {
      if (ws.current === conn)
        stop(
          "computer disconnected. back on this screen. open rendering to reconnect.",
        );
    };
    conn.onmessage = async (e) => {
      if (ws.current !== conn) return;
      try {
        if (e.data instanceof ArrayBuffer) {
          playback.chunk(e.data);
          return;
        }
        const m = JSON.parse(e.data);
        const p = latest.current;
        const matches =
          p.component &&
          m.componentID === p.component.id &&
          m.version === p.component.version &&
          m.epoch === p.epoch;
        switch (m.type) {
          case "invite":
            setInvite(location.origin + "/render-host#" + m.key);
            setPhase("invite");
            break;
          case "confirm":
            setPhase("verify");
            setInvite("");
            break;
          case "approved":
            setPhase("sharing");
            clearTimeout(timer);
            timer = setTimeout(timeout, 90000);
            break;
          case "ready":
            setPhase("starting");
            clearTimeout(timer);
            timer = setTimeout(timeout, 30000);
            break;
          case "offer":
            await playback.offer(m.sdp);
            break;
          case "codec":
            playback.codec(m.mimeType);
            break;
          case "paint":
            if (
              matches &&
              m.revision === p.revision &&
              m.candidate === p.candidate
            ) {
              painted = m.revision;
              activate();
              if (live.current) p.paint(m.revision);
            }
            break;
          case "media":
            if (matches && Array.isArray(m.slots))
              media.current = m.slots
                .slice(0, 16)
                .map(
                  (s: {
                    mediaSlot: string;
                    playback: (typeof playbackStates)[number];
                  }) => ({
                    mediaSlot: String(s.mediaSlot).slice(0, 80),
                    playback: playbackStates.includes(s.playback)
                      ? s.playback
                      : "unknown",
                  }),
                );
            break;
          case "save": {
            let value;
            if (
              live.current &&
              !p.candidate &&
              matches &&
              isJSONObject(m.value)
            )
              try {
                value = await p.save(m.value, m.expected);
              } catch {}
            send(conn, { type: "saved", id: m.id, value });
            break;
          }
          case "result": {
            const job = pending.current.get(m.id);
            if (!job) break;
            pending.current.delete(m.id);
            if (
              m.error === "script_error" ||
              m.error === "inactive_component"
            ) {
              const message =
                m.error === "inactive_component"
                  ? "The streamed component changed."
                  : typeof m.message === "string"
                    ? m.message.slice(0, 1000)
                    : "Remote script failed.";
              job.reject(Object.assign(Error(message), { code: m.error }));
            } else if (m.error) job.reject();
            else job.resolve(m.value);
            break;
          }
          case "diagnostic":
            if (
              matches &&
              p.component &&
              ["log", "info", "warn", "error", "debug"].includes(m.level) &&
              typeof m.message === "string"
            )
              p.diagnostic(p.component, m.level, m.message.slice(0, 2000));
            break;
          case "error":
            if (matches && p.candidate)
              p.error("The computer could not render this version.");
            else conn.close();
            break;
        }
      } catch {
        conn.close();
      }
    };
  };
  const execute = (script: string) =>
    new Promise<unknown>((resolve, reject) => {
      const id = crypto.randomUUID(),
        { component, epoch } = latest.current;
      if (
        !live.current ||
        !ws.current ||
        ws.current.readyState !== WebSocket.OPEN ||
        !component
      )
        return reject(Error("stream offline"));
      const timeout = setTimeout(() => {
        pending.current.get(id)?.reject();
        pending.current.delete(id);
      }, 5500);
      pending.current.set(id, {
        resolve: (v) => {
          clearTimeout(timeout);
          resolve(v);
        },
        reject: (error) => {
          clearTimeout(timeout);
          reject(
            error ??
              Object.assign(
                Error("Remote action outcome unknown. Inspect the canvas."),
                { code: "script_timeout" },
              ),
          );
        },
      });
      send(ws.current, {
        type: "script",
        script,
        id,
        componentID: component.id,
        version: component.version,
        epoch,
      });
    });
  const status = {
    mode: phase === "live" ? "stream" : "direct",
    phase,
    preference,
    transport: transport || null,
    streamingAvailable: props.enabled && available,
    hostID: phase === "live" ? "session" : null,
    get displayFps() {
      return fps.current;
    },
    recommendation: live.current || (strain && available) ? "stream" : "direct",
  };
  function request(mode: Mode) {
    if (mode === "stream") {
      if (!props.enabled || !available || !props.component)
        throw Object.assign(
          Error("Open a component in a supported browser first."),
          { code: "invalid_request" },
        );
      if (phase !== "live") setOpen(true);
      return phase === "live" ? "live" : "awaiting_user";
    }
    stop();
    setPreference(mode);
    return mode;
  }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(invite);
      setCopied(true);
    } catch {
      input.current?.select();
      setCopied(false);
    }
  };
  const playing = phase === "live";
  const panel = (
    <>
      <video
        ref={video}
        playsInline
        muted={!sound}
        className="render-video"
        aria-label="Remote canvas"
        hidden={!playing}
        onClick={(e) => {
          const el = e.currentTarget;
          if (
            !ws.current ||
            !props.component ||
            props.candidate ||
            !el.videoWidth
          )
            return;
          const scale = Math.min(
            el.clientWidth / el.videoWidth,
            el.clientHeight / el.videoHeight,
          );
          const x =
              (e.clientX - el.clientWidth / 2) / (scale * el.videoWidth) + 0.5,
            y =
              (e.clientY - el.clientHeight / 2) / (scale * el.videoHeight) +
              0.5;
          send(ws.current, {
            type: "click",
            x,
            y,
            componentID: props.component.id,
            version: props.component.version,
            epoch: props.epoch,
          });
        }}
      />
      {props.enabled && available && strain && !dismissed && !open && (
        <aside className="notice">
          this screen is slowing down.
          <button onClick={() => setOpen(true)}>render elsewhere</button>
          <button onClick={() => setDismissed(true)}>dismiss</button>
        </aside>
      )}
      {open && (
        <div
          className="render-panel"
          role="dialog"
          aria-label="Rendering"
          onKeyDown={(e) => {
            if (e.key === "Escape") setOpen(false);
          }}
        >
          <div className="render-title">
            <h2>rendering</h2>
            <button
              autoFocus
              onClick={() => setOpen(false)}
              aria-label="Close rendering"
            >
              ×
            </button>
          </div>
          <p role="status">
            {
              {
                direct: "on this screen",
                connecting: "connecting…",
                invite: "choose your rendering computer",
                verify: "confirm the computer",
                sharing: "waiting for tab sharing…",
                starting: "waiting for the first frame…",
                live: "streaming · " + transport,
              }[phase]
            }
          </p>
          {phase === "direct" ? (
            <>
              <button
                aria-pressed={preference === "auto"}
                onClick={() => {
                  setPreference("auto");
                  setDismissed(false);
                }}
              >
                automatic{" "}
                <small>suggest streaming if this screen slows down</small>
              </button>
              <button
                aria-pressed={preference === "direct"}
                onClick={() => setPreference("direct")}
              >
                this screen <small>always render locally</small>
              </button>
              <button disabled={!props.component || !available} onClick={start}>
                stream from a computer{" "}
                <small>
                  {!available
                    ? "stream playback unavailable in this browser"
                    : !props.component
                      ? "create a canvas first"
                      : "use a trusted desktop running chrome"}
                </small>
              </button>
              <small>
                streaming shares the active component, its data and saved state.
                unsaved changes may reset. video provider restrictions still
                apply.
              </small>
            </>
          ) : (
            <>
              {phase === "invite" && (
                <>
                  <p>
                    open this private, single-use link in chrome on a trusted
                    computer within two minutes.
                  </p>
                  <input
                    readOnly
                    ref={input}
                    value={invite}
                    aria-label="Private computer link"
                    onFocus={(e) => e.currentTarget.select()}
                  />
                  <button onClick={copy}>
                    {copied ? "copied" : "copy private link"}
                  </button>
                </>
              )}
              {phase === "verify" && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (ws.current)
                      send(ws.current, {
                        pin: new FormData(e.currentTarget).get("pin"),
                      });
                  }}
                >
                  <label>
                    enter the six digits shown on your computer
                    <input
                      name="pin"
                      inputMode="numeric"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      required
                      autoComplete="off"
                    />
                  </label>
                  <button>confirm and share canvas</button>
                </form>
              )}
              {phase === "sharing" && (
                <small>
                  on your computer select “share this tab”, then choose only the
                  canvas tab.
                </small>
              )}
              {playing && (
                <button onClick={() => setSound((v) => !v)}>
                  {sound ? "mute" : "enable sound"}
                </button>
              )}
              <button onClick={() => request("direct")}>
                {playing ? "return to this screen" : "cancel streaming"}
              </button>
            </>
          )}
        </div>
      )}
    </>
  );
  return {
    panel,
    playing,
    phase,
    status,
    media,
    request,
    stop,
    execute,
    open,
    setOpen,
  };
}
