import { open } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fail } from "./managed.mjs";

// Linux flock locks the shared open-file description, not a PID or path. The
// parent retains the descriptor after flock exits; process death releases it.
// Keep the lock file: unlinking it could allow competing inode locks.
export async function acquireLock(path) {
  if (process.platform !== "linux") throw fail("feed_lock_requires_linux");
  const file = await open(path, "a", 0o600);
  try {
    await file.chmod(0o600);
    await new Promise((resolve, reject) => {
      const child = spawn(
        "/usr/bin/flock",
        ["--exclusive", "--nonblock", "3"],
        { stdio: ["ignore", "ignore", "ignore", file.fd] },
      );
      child.on("error", () => reject(fail("feed_lock_unavailable")));
      child.on("exit", (code) =>
        code === 0 ? resolve() : reject(fail("feed_runner_already_locked")),
      );
    });
    return () => file.close();
  } catch (error) {
    await file.close();
    throw error;
  }
}
