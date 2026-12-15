// Trusted bootstrap in an opaque-origin frame. No owner/agent credentials enter it.
import "../../Canvas/src/artifact";
import { installSlotLayout } from "./slots";
import { installMediaLayout } from "./media";
import { mediaSource } from "../control/media-policy.ts";
import "./screen-fit.css";
import { installPhoneNavigation } from "../../Canvas/src/phoneNavigation";
import { isJSONObject } from "../../Canvas/src/bridge";
import { isFullscreenShortcut } from "../lib/fullscreen-shortcut";
installPhoneNavigation(() => true);
let initialized = false,
  current: any,
  htmlMode = false,
  failed = false;
const pending = new Map<
  string,
  { resolve: (v: any) => void; reject: (e: Error) => void }
>();
const post = (type: string, payload: any) =>
  parent.postMessage({ nova: true, message: { type, payload } }, "*");
const receipt = (status: string, message?: string) =>
  post("render.receipt", {
    instanceID: current?.instanceID,
    artifactID: current?.artifact.id,
    sceneRevision: current?.sceneRevision,
    status,
    message,
  });
const update = (payload: any) => {
  const oldData = JSON.stringify(current?.data),
    oldState = JSON.stringify(current?.state);
  current = payload;
  if (!htmlMode) window.lensNext.artifact?.(payload);
  if (oldData !== JSON.stringify(payload.data))
    window.dispatchEvent(
      new CustomEvent("nova:data", { detail: structuredClone(payload.data) }),
    );
  if (oldState !== JSON.stringify(payload.state))
    window.dispatchEvent(
      new CustomEvent("nova:state", {
        detail: structuredClone(payload.state.value),
      }),
    );
};
(window as any).nova = Object.freeze({
  getState: () => structuredClone(current?.state?.value || {}),
  getData: () => structuredClone(current?.data || {}),
  setState: (value: unknown) =>
    new Promise((resolve, reject) => {
      if (!isJSONObject(value)) {
        reject(Error("Expected bounded JSON state."));
        return;
      }
      const requestID = crypto.randomUUID();
      pending.set(requestID, { resolve, reject });
      post("state.update", {
        requestID,
        instanceID: current.instanceID,
        artifactID: current.artifact.id,
        definitionVersion: current.artifact.definition.version,
        sceneRevision: current.sceneRevision,
        expectedRevision: current.state.revision,
        value,
      });
      setTimeout(() => {
        if (pending.delete(requestID))
          reject(Error("State acknowledgement timed out."));
      }, 5000);
    }),
  reportError: (message: unknown) =>
    receipt("error", String(message).slice(0, 1000)),
});
window.webkit = {
  messageHandlers: {
    lens: {
      postMessage(message: any) {
        post(message.type, message.payload);
      },
    },
  },
};
async function loadHTML(source: string) {
  const parsed = new DOMParser().parseFromString(source, "text/html");
  for (const attr of parsed.documentElement.attributes)
    if (!attr.name.startsWith("on"))
      document.documentElement.setAttribute(attr.name, attr.value);
  // Keep Nova's sandbox CSP first. User markup cannot relax that policy.
  document.querySelectorAll("script").forEach((script) => script.remove());
  document.head.insertAdjacentHTML("beforeend", parsed.head.innerHTML);
  document.body.innerHTML = parsed.body.innerHTML;
  for (const attr of parsed.body.attributes)
    document.body.setAttribute(attr.name, attr.value);
  const scripts = Array.from(document.querySelectorAll("script")).filter(
    (s) => s.type !== "application/json",
  );
  for (const old of scripts) {
    const script = document.createElement("script");
    for (const a of old.attributes) script.setAttribute(a.name, a.value);
    script.textContent = old.textContent;
    if (script.src || script.type === "module")
      await new Promise<void>((resolve, reject) => {
        script.onload = () => resolve();
        script.onerror = () => reject(Error("HTML script failed to load."));
        old.replaceWith(script);
      });
    else old.replaceWith(script);
  }
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  if (!failed) {
    const visible = Array.from(document.body.querySelectorAll("*")).some(
      (node) => {
        if (node.closest("script,style,template")) return false;
        const rect = node.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        for (
          let ancestor: Element | null = node;
          ancestor;
          ancestor = ancestor.parentElement
        ) {
          const style = getComputedStyle(ancestor);
          if (
            style.display === "none" ||
            style.visibility !== "visible" ||
            Number(style.opacity) === 0
          )
            return false;
        }
        return (
          /^(CANVAS|svg|IMG|VIDEO|INPUT|BUTTON)$/.test(node.tagName) ||
          (["NOVA-VIDEO", "IFRAME"].includes(node.tagName) &&
            !!mediaSource(
              node.getAttribute("src") ||
                node.getAttribute("data-nova-media-src"),
            )) ||
          Array.from(node.childNodes).some(
            (n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim(),
          )
        );
      },
    );
    if (!visible) throw Error("Component produced no visible content.");
    receipt("paint");
  }
}
window.addEventListener("error", (e) => {
  if (htmlMode) {
    failed = true;
    receipt("error", e.message || "HTML resource or script failed.");
  }
});
window.addEventListener("unhandledrejection", (e) => {
  if (htmlMode) {
    failed = true;
    receipt("error", String(e.reason));
  }
});
window.addEventListener("message", async (event) => {
  if (event.source !== parent || !event.data?.nova) return;
  const { type, payload } = event.data;
  if (type === "init" && !initialized) {
    initialized = true;
    htmlMode = event.data.format === "html";
    Object.defineProperty(window, "__novaWasm", {
      value: event.data.wasm,
      writable: false,
    });
    current = payload;
    if (htmlMode) {
      try {
        await loadHTML(payload.artifact.source);
      } catch (e) {
        receipt("error", String(e));
      }
    } else update(payload);
  }
  if (type === "update" && initialized) {
    update(payload);
    if (htmlMode && !failed)
      requestAnimationFrame(() =>
        requestAnimationFrame(() => receipt("paint")),
      );
  }
  if (type === "ack") {
    const p = pending.get(payload.requestID);
    if (p) {
      pending.delete(payload.requestID);
      if (payload.error) p.reject(Error(payload.error));
      else {
        current = {
          ...current,
          state: { revision: payload.revision, value: payload.value },
        };
        window.dispatchEvent(
          new CustomEvent("nova:state", {
            detail: structuredClone(payload.value),
          }),
        );
        p.resolve(payload.value);
      }
    }
    window.lensNext.stateAck?.(payload);
  }
  if (type === "script" && initialized) {
    const script = document.createElement("script");
    // Blob script instead of eval. Output returns through a private closure callback,
    // and is bounded before crossing the frame boundary.
    const callback = "__novaScript_" + crypto.randomUUID().replaceAll("-", "");
    (window as any)[callback] = (value: any, error?: string) => {
      delete (window as any)[callback];
      script.remove();
      try {
        const encoded = JSON.stringify(value === undefined ? null : value);
        if (encoded.length > 32000) throw Error("Script result exceeds 32KB.");
        post("script.result", {
          id: payload.id,
          value: JSON.parse(encoded),
          error,
        });
      } catch {
        post("script.result", {
          id: payload.id,
          error: "Script result must be bounded JSON.",
        });
      }
    };
    const url = URL.createObjectURL(
      new Blob(
        [
          `(async()=>{try{const value=await(async()=>{${payload.script}\n})();window[${JSON.stringify(callback)}](value)}catch(e){window[${JSON.stringify(callback)}](null,String(e).slice(0,1000))}})();`,
        ],
        { type: "text/javascript" },
      ),
    );
    script.src = url;
    script.onload = () => URL.revokeObjectURL(url);
    script.onerror = () => {
      URL.revokeObjectURL(url);
      (window as any)[callback]?.(null, "Script could not execute.");
    };
    document.body.append(script);
  }
});
installMediaLayout((players) => {
  if (current)
    post("media.layout", {
      instanceID: current.instanceID,
      artifactID: current.artifact.id,
      definitionVersion: current.artifact.definition.version,
      players,
    });
});
installSlotLayout(
  (slots) => {
    if (current)
      post("slot.layout", {
        instanceID: current.instanceID,
        definitionVersion: current.artifact.definition.version,
        sceneRevision: current.sceneRevision,
        slots,
      });
  },
  () => current?.slotNames ?? [],
);
post("ready", { surface: "artifact" });

// Input in the sandbox does not bubble to the display. Send no keys or coordinates.
for (const type of ["pointerdown", "pointermove", "wheel", "keydown"]) {
  window.addEventListener(type, (event) => {
    if (event.isTrusted) post("input.activity", {});
  }, { capture: true, passive: true });
}

window.addEventListener("keydown", (event) => {
  if (isFullscreenShortcut(event)) {
    event.preventDefault();
    post("input.fullscreen", {});
    return;
  }
  if (
    (event.target as HTMLElement)?.closest?.(
      "input,textarea,select,[contenteditable]",
    )
  )
    return;
  if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
    event.preventDefault();
    post("input.navigation", {
      action: event.key === "ArrowRight" ? "next" : "previous",
    });
  }
});
