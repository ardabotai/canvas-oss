const DEFAULT_POSTHOG_HOST = "https://us.i.posthog.com";
const CAPTURE_PATH = "/i/v0/e/";
const ARCHIVE_EXT = /\.(tar\.gz|tgz|zip)$/i;

export const NATIVE_TARGETS = [
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu",
  "x86_64-pc-windows-msvc",
];

export function posthogConfig(env) {
  const token =
    typeof env?.POSTHOG_PROJECT_TOKEN === "string"
      ? env.POSTHOG_PROJECT_TOKEN.trim()
      : "";
  if (!token) return null;
  const rawHost =
    typeof env?.POSTHOG_HOST === "string" && env.POSTHOG_HOST.trim()
      ? env.POSTHOG_HOST.trim()
      : DEFAULT_POSTHOG_HOST;
  return { token, host: rawHost.replace(/\/+$/, "") };
}

export function parseDownloadPath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname || "");
  } catch {
    return null;
  }
  const name = decoded.replace(/^\/+/, "");
  if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) {
    return null;
  }
  const ext = name.match(ARCHIVE_EXT);
  if (!ext) return null;
  const base = name.slice(0, -ext[0].length);
  if (!base.startsWith("nova-cast-")) return null;
  for (const target of NATIVE_TARGETS) {
    const suffix = `-${target}`;
    if (!base.endsWith(suffix)) continue;
    const version = base.slice("nova-cast-".length, -suffix.length);
    if (!version) return null;
    return { artifact: name, target, arch: target, version };
  }
  return null;
}

export function shouldCaptureDownload(request, response, download) {
  return Boolean(
    download &&
      request.method === "GET" &&
      response.status === 200 &&
      !request.headers.get("range"),
  );
}

export function downloadStartedPayload(token, download, distinctId) {
  return {
    api_key: token,
    event: "download_started",
    distinct_id: distinctId,
    properties: {
      artifact: download.artifact,
      target: download.target,
      arch: download.arch,
      version: download.version,
      $process_person_profile: false,
      $ip: null,
    },
  };
}

export async function captureDownloadStarted(env, download, deps = {}) {
  const config = posthogConfig(env);
  if (!config || !download) return false;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const randomId = deps.randomId ?? (() => crypto.randomUUID());
  try {
    const response = await fetchImpl(`${config.host}${CAPTURE_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        downloadStartedPayload(config.token, download, randomId()),
      ),
    });
    return Boolean(response?.ok);
  } catch {
    return false;
  }
}

export async function handleDownloadRequest(request, env, ctx, deps) {
  const response = await env.ASSETS.fetch(request);
  const download = parseDownloadPath(new URL(request.url).pathname);
  if (shouldCaptureDownload(request, response, download) && posthogConfig(env)) {
    ctx.waitUntil(captureDownloadStarted(env, download, deps));
  }
  return response;
}
