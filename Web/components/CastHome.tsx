"use client";
import { useCast } from "@/lib/use-cast";
import { Nova } from "./Nova";
import { Cube } from "./Cube";
import { useState } from "react";

export function CastHome() {
  const cast = useCast();
  const [copied, setCopied] = useState(false);
  if (cast.device)
    return (
      <main className="cast-screen">
        <section aria-label="TV canvas">
          <h1>Canvas is on {cast.device}</h1>
          {!cast.state ? (
            <>
              <Cube />
              <p role="status">Connecting to your TV…</p>
            </>
          ) : cast.state.pair ? (
            <>
              <p>Send a picture of the QR on your TV to your AI agent.</p>
              <a
                className="pair-link"
                href={cast.state.pair.link}
                target="_blank"
                rel="noreferrer"
              >
                {cast.state.pair.link}
              </a>
              <button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(
                      `Connect to my Canvas TV screen using ${cast.state!.pair!.link}\nRead ${location.origin}/agent to get started. Full reference at ${location.origin}/SKILL.md. Probe the code before claiming, save a claimKey and controlToken privately, and verify actual browser results.`,
                    );
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                  } catch {
                    setCopied(false);
                  }
                }}
              >
                {copied ? "Instructions copied" : "Copy TV agent instructions"}
              </button>
            </>
          ) : (
            <p role="status">
              {cast.state.status === "Connected"
                ? "Agent connected to your TV canvas."
                : cast.state.status === "Connecting"
                  ? "Connecting to your TV…"
                  : "TV disconnected. Reconnecting…"}
            </p>
          )}
          <button onClick={cast.stop}>Stop casting</button>
          {cast.notice && <p role="alert">{cast.notice}</p>}
        </section>
      </main>
    );
  return (
    <>
      <Nova
        firstInstruction={
          cast.available ? (
            <>
              Set this screen to fullscreen (F), or{" "}
              <button
                className="cast-inline"
                onClick={() => void cast.start()}
                disabled={cast.opening}
              >
                Cast to your TV
              </button>
              .
            </>
          ) : cast.canMirrorTab ? (
            <>
              Set this screen to fullscreen (F), or{" "}
              <a
                href="https://support.google.com/chromecast/answer/3228332"
                target="_blank"
                rel="noopener noreferrer"
                aria-label="How to cast this Chrome tab to a TV"
              >
                cast this Chrome tab to a TV
              </a>
              .
            </>
          ) : undefined
        }
      />
      {cast.notice && (
        <aside className="notice" role="alert">
          {cast.notice}
        </aside>
      )}
    </>
  );
}
