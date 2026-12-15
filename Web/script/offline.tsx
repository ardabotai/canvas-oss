// Local, read-only recovery. Never load owner credentials, drafts, or control APIs.
import React from "react";
import { awaitRecovery, type RecoveryHost } from "../lib/recovery-startup";
import { createRoot } from "react-dom/client";
import { ComponentFrame } from "../components/ComponentFrame";
import { parseWorkspace } from "../lib/canvas";
const mount = document.getElementById("board")!;
const status = document.getElementById("saved")!;
const retry = document.querySelector<HTMLAnchorElement>("a")!;
retry.href = location.pathname === "/appliance" ? "/appliance" : "/";
const abort = new AbortController();
window.addEventListener("pagehide", () => abort.abort(), { once: true });
void (async () => {
  try {
    const recovered = await awaitRecovery(
      window as typeof window & RecoveryHost,
      abort.signal,
    );
    if (abort.signal.aborted) return;
    const id =
      recovered.tabID ||
      (location.pathname === "/appliance"
        ? localStorage.getItem("nova.appliance.nova.tab")
        : sessionStorage.getItem("nova.tab"));
    const raw = recovered.workspace
      ? JSON.stringify(recovered.workspace)
      : id && localStorage.getItem(`nova.canvas.v2.${id}`);
    if (raw) {
      const w = parseWorkspace(JSON.parse(raw));
      const c = w.components.find((c) => c.id === w.focusedID);
      if (c) {
        document.body.classList.add("has-board");
        status.textContent = `Last saved ${w.savedAt ? new Date(w.savedAt).toLocaleString() : "time unknown"} · Content may be stale. Reconnect for updates.`;
        createRoot(mount).render(
          <ComponentFrame
            component={c}
            revision={w.revision}
            readOnly
            chromeTips={false}
            onPaint={() => {}}
            onError={() => {
              status.textContent =
                "Saved board could not render. Reconnect to recover it.";
            }}
            onSave={() => {
              throw Error("Reconnect to save changes.");
            }}
            onNavigate={() => {}}
            onFullscreen={() => {}}
          />,
        );
      }
    }
  } catch {
    if (!abort.signal.aborted)
      status.textContent =
        "Saved board could not load. Reconnect or reload to recover it.";
  }
})();
