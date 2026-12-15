import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const directory = fileURLToPath(
  new URL("../ConnectionService/", import.meta.url),
);
const image = "nova-connections-dev";
function runtime() {
  if (
    process.env.NOVA_ELIXIR_RUNTIME !== "docker" &&
    spawnSync("mix", ["--version"], { stdio: "ignore" }).status === 0
  )
    return "native";
  if (
    spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" })
      .status !== 0
  ) {
    const build = spawnSync(
      "docker",
      ["build", "--target", "development", "-t", image, directory],
      { stdio: "inherit" },
    );
    if (build.status !== 0)
      throw Error(
        "Install Elixir 1.18+ or start Docker to run the connection service.",
      );
  }
  return "docker";
}

export function mixProcess(command, env = {}, { port, name } = {}) {
  const mode = runtime();
  const childEnv = { ...process.env, ...env };
  if (mode === "native") {
    const child = spawn("sh", ["-c", command], {
      cwd: directory,
      env: childEnv,
      stdio: "inherit",
      detached: true,
    });
    child.novaRuntime = mode;
    return child;
  }
  const args = ["run", "--rm", "--init"];
  if (env.NOVA_STATE_DIR) {
    args.push("-v", `${env.NOVA_STATE_DIR}:/nova-state`);
    childEnv.NOVA_STATE_DIR = "/nova-state";
  }
  if (name) args.push("--name", name);
  if (port) args.push("-p", `127.0.0.1:${port}:${port}`);
  args.push(
    "-v",
    `${directory}:/app`,
    "-w",
    "/app",
    "-e",
    "HOST=0.0.0.0",
    "-e",
    `MIX_BUILD_PATH=/app/_build/docker/${env.MIX_ENV || "dev"}`,
  );
  for (const key of Object.keys(env)) if (key !== "HOST") args.push("-e", key);
  // Secret values travel via environment, never command arguments or logs.
  args.push(image, "sh", "-c", command);
  const child = spawn("docker", args, {
    env: childEnv,
    stdio: "inherit",
    detached: true,
  });
  child.novaRuntime = mode;
  return child;
}

export async function startConnections({
  origin,
  port,
  secret = randomBytes(32).toString("base64url"),
  limits = {},
  signal = undefined,
}) {
  const name = `nova-connections-${process.pid}-${randomBytes(4).toString("hex")}`;
  const env = {
    MIX_ENV: "dev",
    NOVA_PUBLIC_ORIGIN: origin,
    NOVA_CONNECTION_PORT: String(port),
    NOVA_CONTROL_SECRET: secret,
    HOST: "127.0.0.1",
    ...limits,
  };
  const child = mixProcess(
    "(mix deps.loadpaths --no-compile >/dev/null 2>&1 || mix deps.get) && exec mix run --no-halt",
    env,
    {
      port,
      name,
    },
  );
  const url = `http://127.0.0.1:${port}`;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    // docker stop waits for BEAM shutdown and removes this task's container only.
    if (child.novaRuntime === "docker")
      spawnSync("docker", ["stop", "-t", "3", name], {
        stdio: "ignore",
        timeout: 8000,
      });
    if (child.exitCode === null) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    }
  };
  signal?.addEventListener("abort", () => void stop(), { once: true });
  let ready = false;
  for (let attempt = 0; attempt < 300; attempt++) {
    if (child.exitCode !== null || signal?.aborted) break;
    try {
      const r = await fetch(`${url}/internal/health`, {
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(500),
      });
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      /* The service is still starting. */
    }
    await delay(200);
  }
  if (!ready) {
    await stop();
    throw Error("Elixir connection service did not become healthy.");
  }
  return { child, url, secret, stop };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  if (command !== "test")
    throw Error("Usage: node script/connections.mjs test");
  const child = mixProcess(
    "(mix deps.loadpaths --no-compile >/dev/null 2>&1 || mix deps.get) && mix format --check-formatted && mix compile --warnings-as-errors && mix test",
    { MIX_ENV: "test" },
  );
  child.on("exit", (code) => process.exit(code ?? 1));
}
