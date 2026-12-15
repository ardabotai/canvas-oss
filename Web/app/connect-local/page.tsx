"use client";
import { useState } from "react";
import { browserProof } from "@/lib/browser-proof";
export default function ConnectLocal() {
  const [status, setStatus] = useState("");
  async function approve() {
    setStatus("Approving…");
    try {
      const [id, approval] = location.hash.slice(1).split(".");
      if (!/^[\w-]{43}$/.test(id || "") || !/^[\w-]{43}$/.test(approval || ""))
        throw Error("Invalid approval link.");
      const proof = await browserProof(new AbortController().signal);
      const r = await fetch("/control/local/approve", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(proof ? { "x-nova-browser-token": proof } : {}),
        },
        body: JSON.stringify({ id, approval }),
      });
      if (!r.ok)
        throw Error(
          "Approval failed or expired. Request a new link from your agent.",
        );
      history.replaceState(null, "", "/connect-local");
      setStatus("Approved. Return to your agent.");
    } catch (e) {
      setStatus(e instanceof Error ? e.message : "Approval failed.");
    }
  }
  return (
    <main
      style={{
        minHeight: "100dvh",
        display: "grid",
        placeContent: "center",
        padding: 32,
        maxWidth: 640,
        margin: "auto",
        gap: 24,
      }}
    >
      <h1>Connect your local agent</h1>
      <p>
        Approve only a link requested by your agent on your computer. This
        allows its Canvas connector to launch canvases for 30 days. Your agent
        must ask which screen to use before taking over playback.
      </p>
      <button
        disabled={status === "Approving…" || status.startsWith("Approved.")}
        onClick={() => void approve()}
      >
        Approve connector
      </button>
      <p role="status">{status}</p>
      <p>Revoke access with nova-local logout on that computer.</p>
    </main>
  );
}
