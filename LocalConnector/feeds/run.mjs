#!/usr/bin/env node
import { readFile, mkdir } from "node:fs/promises";
import { join, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ManagedFeed,
  validateConfig,
  jsonLoader,
  privateJSON,
  fail,
} from "./managed.mjs";
import { nativeControl, canvasPublisher } from "./native.mjs";
import { acquireLock } from "./lock.mjs";

export async function run(
  config,
  { signal, once = false, fetcher = fetch, control } = {},
) {
  config = validateConfig(config);
  if (
    ![config.stateDirectory, config.nativeStateDirectory, config.binary].every(
      (p) => typeof p === "string" && isAbsolute(p),
    )
  )
    throw fail("absolute_paths_required");
  if (
    resolve(config.stateDirectory) !==
    resolve(config.nativeStateDirectory, "feeds")
  )
    throw fail("feed_directory_must_belong_to_screen");
  await mkdir(config.stateDirectory, { recursive: true, mode: 0o700 });
  const unlock = await acquireLock(join(config.stateDirectory, "runner.lock"));
  const feeds = [];
  let timer;
  try {
    // Shared Canvas revision requires serialized read/check/write transactions.
    let queue = Promise.resolve();
    const native =
      control ||
      nativeControl({
        binary: config.binary,
        stateDirectory: config.nativeStateDirectory,
      });
    for (const f of config.feeds) {
      const publish = canvasPublisher(native, f);
      const feed = new ManagedFeed({
        config: f,
        cacheDirectory: config.stateDirectory,
        load: jsonLoader(f, { fetcher }),
        publish: (data, abort) => {
          const task = queue.then(() => {
            if (abort.aborted) throw fail("cancelled");
            return publish(data, abort);
          });
          queue = task.catch(() => {});
          return task;
        },
      });
      await feed.restore();
      feeds.push(feed);
    }
    const status = () =>
      privateJSON(join(config.stateDirectory, "status.json"), {
        schema: 1,
        running: feeds.some((f) => !f.stopped),
        updatedAt: Date.now(),
        feeds: feeds.map((f) => f.status()),
      });
    const stop = () => {
      clearTimeout(timer);
      for (const feed of feeds) void feed.stop();
    };
    signal?.addEventListener("abort", stop, { once: true });
    try {
      do {
        if (signal?.aborted) break;
        await Promise.all(feeds.map((f) => f.tick()));
        await status();
        if (once || signal?.aborted) break;
        await new Promise((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", wake);
            resolve();
          };
          timer = setTimeout(wake, 1000);
          signal?.addEventListener("abort", wake, { once: true });
        });
      } while (!signal?.aborted);
    } finally {
      signal?.removeEventListener("abort", stop);
      await Promise.all(feeds.map((f) => f.stop()));
      await status();
    }
  } finally {
    clearTimeout(timer);
    await unlock();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const abort = new AbortController();
  process.once("SIGINT", () => abort.abort());
  process.once("SIGTERM", () => abort.abort());
  try {
    const input = await readFile(process.argv[2]);
    if (input.length > 64000) throw fail("invalid_config");
    await run(JSON.parse(input), {
      signal: abort.signal,
      once: process.argv.includes("--once"),
    });
  } catch {
    // Neither provider URLs, error bodies, credentials, nor private paths are emitted.
    console.error(
      "Managed feeds stopped. Check the private configuration, native connection, and status.json.",
    );
    process.exitCode = 1;
  }
}
