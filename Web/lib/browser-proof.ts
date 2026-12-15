type Turnstile = {
  render: (container: HTMLElement, options: Record<string, unknown>) => string;
  remove: (id: string) => void;
};
declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}
let loading: Promise<void> | undefined;
function load() {
  if (window.turnstile) return Promise.resolve();
  return (loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src =
      "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    const timer = setTimeout(() => fail(), 15000);
    const fail = () => {
      clearTimeout(timer);
      script.remove();
      loading = undefined;
      reject(
        Error("Browser verification could not load. Reconnect to try again."),
      );
    };
    script.onload = () => {
      clearTimeout(timer);
      resolve();
    };
    script.onerror = fail;
    document.head.appendChild(script);
  }));
}
export async function browserProof(
  signal: AbortSignal,
): Promise<string | null> {
  const response = await fetch("/control/browser-config", { signal });
  if (!response.ok) throw Error("Could not connect. Try reconnecting.");
  const { siteKey } = await response.json();
  if (!siteKey) return null;
  await load();
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const container = document.createElement("div");
    container.setAttribute("aria-label", "Browser verification");
    Object.assign(container.style, {
      position: "fixed",
      bottom: "80px",
      left: "50%",
      transform: "translateX(-50%)",
      zIndex: "100",
    });
    document.body.appendChild(container);
    let id: string | undefined;
    let settled = false;
    const finish = (token?: string, reason?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (id) window.turnstile?.remove(id);
      container.remove();
      if (reason) reject(reason);
      else resolve(token!);
    };
    const abort = () => finish(undefined, Error("Connection canceled."));
    const failed = () =>
      finish(
        undefined,
        Error("Browser verification failed. Reconnect to try again."),
      );
    const timer = setTimeout(failed, 120000);
    signal.addEventListener("abort", abort, { once: true });
    try {
      id = window.turnstile!.render(container, {
        sitekey: siteKey,
        action: "nova_canvas",
        theme: "dark",
        appearance: "interaction-only",
        callback: (token: string) => finish(token),
        "error-callback": failed,
        "expired-callback": failed,
        "timeout-callback": failed,
      });
    } catch {
      failed();
    }
  });
}
