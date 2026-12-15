process.on("uncaughtException", () => {
  process.stderr.write("private_host_failed\n");
  process.exit(1);
});
process.on("unhandledRejection", () => {
  process.stderr.write("private_host_failed\n");
  process.exit(1);
});
import { readFile, writeFile, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { createDelegatedHost } from "./delegated-host.mjs";
const statePath =
  process.env.CANVAS_DISPLAY_CONFIG ||
  join(homedir(), ".nova-local/display/current.json");
const binary =
  process.env.CANVAS_PRIVATE_CLI || join(homedir(), ".local/bin/canvas");
const config = JSON.parse(await readFile(statePath, "utf8"));
const origin = new URL(config.origin);
if (
  origin.protocol !== "https:" &&
  !(origin.protocol === "http:" && origin.hostname === "127.0.0.1")
)
  throw Error("invalid_relay_origin");
if (
  origin.username ||
  origin.password ||
  origin.search ||
  origin.hash ||
  origin.pathname !== "/"
)
  throw Error("invalid_relay_origin");
for (const name of ["hostToken", "instance", "sessionID"])
  if (typeof config[name] !== "string" || !config[name])
    throw Error("invalid_host_binding");
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright-core"
);
async function cli(command, args, signal) {
  // No child stdout/stderr is forwarded: browser output can contain page data.
  const child = execFile(
    binary,
    [command],
    { timeout: 10000, maxBuffer: 6500000, signal },
    () => {},
  );
  const result = await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (v) => {
      if (out.length < 6500000) out += v;
    });
    child.on("error", () => reject(Error("renderer_unavailable")));
    child.on("exit", (code) => {
      if (code !== 0) return reject(Error("renderer_unavailable"));
      try {
        resolve(JSON.parse(out));
      } catch {
        reject(Error("renderer_unavailable"));
      }
    });
    child.stdin.end(JSON.stringify(args));
  });
  if (result.ok === false) throw Error("renderer_unavailable");
  return result;
}
const recoveryFile = join(dirname(statePath), "private-control-recovery.json");
const binding = {
  sessionID: config.sessionID,
  generation: config.generation,
  deviceID: config.deviceID,
};
const driver = {
  async ready(signal) {
    const s = await cli("host_status", { sessionID: config.sessionID }, signal);
    if (!["capturing", "streaming"].includes(s.state))
      throw Error("renderer_not_ready");
  },
  async present(url, signal, deadline) {
    signal?.throwIfAborted();
    await writeFile(recoveryFile, JSON.stringify(binding), { mode: 0o600 });
    await cli(
      "__host_browser",
      {
        sessionID: config.sessionID,
        action: "navigate",
        url,
        privateDeadline: deadline,
      },
      signal,
    );
  },
  async restore() {
    await cli("__host_browser", {
      sessionID: config.sessionID,
      action: "canvas",
    });
    await rm(recoveryFile, { force: true });
  },
};
try {
  const previous = JSON.parse(await readFile(recoveryFile, "utf8"));
  if (JSON.stringify(previous) !== JSON.stringify(binding))
    throw Error("private_recovery_binding_mismatch");
  await driver.restore();
} catch (error) {
  if (error.code !== "ENOENT") throw Error("private_recovery_required");
}
const host = createDelegatedHost({
  chromium,
  executablePath: config.chrome,
  driver,
});
let stopping = false,
  lastContact = Date.now();
const headers = {
  authorization: "Bearer " + config.hostToken,
  "x-nova-host-lease": config.instance,
  "content-type": "application/json",
};
async function request(path, body, timeout = 25000) {
  const r = await fetch(new URL(path, origin), {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
    redirect: "error",
  });
  const value = await r.json();
  if (
    r.status === 401 ||
    (r.status === 409 && value.error?.code === "host_lease_lost")
  ) {
    stopping = true;
    throw Error("host_binding_lost");
  }
  if (!r.ok) throw Error("relay_unavailable");
  return value;
}
process.on("SIGTERM", () => {
  stopping = true;
});
process.on("SIGINT", () => {
  stopping = true;
});
try {
  while (!stopping) {
    try {
      await host.tick();
      const value = await request("/display/host/private/next", {});
      lastContact = Date.now();
      const item = value.result;
      if (!item || item.type === "idle") continue;
      let result;
      try {
        result = await host.command(item);
      } catch {
        result = { ok: false, error: { code: "private_control_failed" } };
      }
      await request(
        "/display/host/private/result",
        { id: item.id, result },
        10000,
      );
    } catch {
      // Lost response is never replayed. Preserve no private contents in logs.
      if (Date.now() - lastContact > 30000 || stopping)
        await host.close().catch(() => {});
      if (!stopping) await new Promise((r) => setTimeout(r, 1000));
    }
  }
} finally {
  await host.close().catch(() => {});
}
