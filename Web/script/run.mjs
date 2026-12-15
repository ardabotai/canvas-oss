import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { startConnections } from "./connections.mjs";

const port = Number(process.env.PORT || 3000);
const origin = process.env.NOVA_PUBLIC_ORIGIN || `http://127.0.0.1:${port}`;
let connections;
let web;
let stopping = false;
const shutdown = new AbortController();
async function stop(code) {
  if (stopping) return;
  stopping = true;
  web?.kill("SIGTERM");
  shutdown.abort();
  await connections?.stop();
  process.exit(code);
}
process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));
const env = { ...process.env, NOVA_PUBLIC_ORIGIN: origin };
if (!env.NOVA_CONTROL_URL) {
  const stateDir =
    env.NOVA_STATE_DIR ||
    (port === 3000
      ? fileURLToPath(
          new URL("../ConnectionService/.nova-state", import.meta.url),
        )
      : undefined);
  if (stateDir) {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    if (!env.NOVA_CONTROL_SECRET) {
      const keyPath = join(stateDir, ".service-key");
      try {
        env.NOVA_CONTROL_SECRET = (await readFile(keyPath, "utf8")).trim();
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        env.NOVA_CONTROL_SECRET = randomBytes(32).toString("base64url");
        await writeFile(keyPath, env.NOVA_CONTROL_SECRET, {
          mode: 0o600,
          flag: "wx",
        });
      }
    }
  }
  const connectionPort = Number(env.NOVA_CONNECTION_PORT || port + 1);
  connections = await startConnections({
    origin,
    port: connectionPort,
    secret: env.NOVA_CONTROL_SECRET,
    limits: stateDir ? { NOVA_STATE_DIR: stateDir } : {},
    signal: shutdown.signal,
  });
  env.NOVA_CONTROL_URL = connections.url;
  env.NOVA_CONTROL_SECRET = connections.secret;
  env.NOVA_SOCKET_ORIGIN ||= connections.url;
}
web = spawn(process.execPath, ["server.mjs", ...process.argv.slice(2)], {
  cwd: new URL("../", import.meta.url),
  env,
  stdio: "inherit",
});
web.on("exit", (code) => void stop(code ?? 1));
connections?.child.on("exit", () => {
  if (!stopping) void stop(1);
});
