/** Chrome 95 first recognized `'wasm-unsafe-eval'`. Chromecast Ultra is Chrome ~90. */
export const WASM_UNSAFE_EVAL_MIN_CHROME = 95;
/** Firefox 102 first recognized `'wasm-unsafe-eval'`. */
export const WASM_UNSAFE_EVAL_MIN_FIREFOX = 102;

export const CHROME90_CAST_UA =
  "Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.225 Safari/537.36 CrKey/1.56.500000";

export const CHROME90_RENDERER_SCRIPT_SRC =
  "'unsafe-inline' blob: https: 'unsafe-eval'";
export const MODERN_RENDERER_SCRIPT_SRC =
  "'unsafe-inline' blob: https: 'wasm-unsafe-eval'";

function currentUserAgent(
  userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent,
) {
  return userAgent;
}

export function needsUnsafeEvalForWasm(userAgent?: string) {
  const ua = currentUserAgent(userAgent);
  const chrome = /(?:Chrome|Chromium)\/(\d+)/.exec(ua);
  if (chrome) return Number(chrome[1]) < WASM_UNSAFE_EVAL_MIN_CHROME;
  const firefox = /Firefox\/(\d+)/.exec(ua);
  if (firefox) return Number(firefox[1]) < WASM_UNSAFE_EVAL_MIN_FIREFOX;
  return false;
}

export function rendererScriptSrc(userAgent?: string) {
  // Chrome ~90 logs `'wasm-unsafe-eval'` as invalid and ignores it, so
  // WebAssembly.compile is blocked unless `'unsafe-eval'` is present.
  // Modern browsers keep wasm-only eval; do not relax the parent page.
  return needsUnsafeEvalForWasm(userAgent)
    ? CHROME90_RENDERER_SCRIPT_SRC
    : MODERN_RENDERER_SCRIPT_SRC;
}

export function rendererFrameCsp(userAgent?: string) {
  return `default-src 'none'; script-src ${rendererScriptSrc(userAgent)}; style-src 'unsafe-inline' https:; img-src data: blob: https:; connect-src https: wss:; font-src data: https:; media-src blob: https:; frame-src 'none'; worker-src blob:; object-src 'none'; base-uri 'none'; form-action 'none'`;
}

export function rendererFrameHTML({
  js,
  css,
  tokens,
  diagnosticScript,
  userAgent,
}: {
  js: string;
  css: string;
  tokens: string;
  diagnosticScript: string;
  userAgent?: string;
}) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${rendererFrameCsp(userAgent)}"><style>${tokens}${css}html,body{margin:0;min-height:100%;background:#080808;color:#f4f4f4;font-family:system-ui}</style></head><body><div id="root"></div><script>${diagnosticScript}</script><script>${js.replaceAll("</script", "<\\/script")}</script></body></html>`;
}
