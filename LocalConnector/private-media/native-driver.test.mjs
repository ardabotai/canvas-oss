import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createDelegatedHost } from "./delegated-host.mjs";
const { chromium } =
  await import("../../Web/node_modules/@playwright/test/index.mjs");
test("private pilot navigates the real native capture source and restores its original page", async () => {
  const state = await mkdtemp(join(tmpdir(), "cv-private-native-"));
  const binary = resolve(
    process.env.CANVAS_TEST_BINARY || "LocalConnector/cli/target/debug/canvas",
  );
  const env = { ...process.env, NOVA_LOCAL_STATE_DIR: state },
    sessionID = "private-driver";
  function cli(command, args) {
    return new Promise((resolve, reject) => {
      const child = spawn(binary, [command], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(Error("native_driver_timeout:" + command));
      }, 20000);
      child.stdout.on("data", (c) => (out += c));
      child.on("error", () => {
        clearTimeout(timer);
        reject(Error("native_driver_failed"));
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        try {
          const v = JSON.parse(out);
          if (code || v.ok === false)
            reject(Error("native_driver_failed:" + JSON.stringify(v)));
          else resolve(v);
        } catch {
          reject(Error("native_driver_failed"));
        }
      });
      child.stdin.end(JSON.stringify(args));
      child.on("exit", () => {
        child.stdout.destroy();
        child.stderr.destroy();
      });
    });
  }
  const server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end("<h1>Original native dashboard</h1>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  let host;
  try {
    await cli("host_start", {
      sessionID,
      presentationURL: `http://127.0.0.1:${server.address().port}`,
      mode: "headless",
    });
    host = createDelegatedHost({
      chromium,
      executablePath: process.env.NOVA_HOST_CHROME || "/usr/bin/chromium",
      driver: {
        async ready() {
          const v = await cli("host_status", { sessionID });
          assert.ok(["capturing", "streaming"].includes(v.state));
        },
        async present(url, signal, deadline) {
          await cli("__host_browser", {
            sessionID,
            action: "navigate",
            url,
            privateDeadline: deadline,
          });
        },
        async restore() {
          await cli("__host_browser", { sessionID, action: "canvas" });
        },
      },
    });
    await host.command({ sessionID: "test-grant", action: "begin" });
    const frame = await host.command({
      sessionID: "test-grant",
      action: "frame",
    });
    assert.ok(frame.jpeg.length > 1000);
    const visible = await cli("__host_browser", {
      sessionID,
      action: "script",
      script: "return document.body.innerText;",
    });
    assert.ok(JSON.stringify(visible).includes("Private"));
    assert.ok(!JSON.stringify(visible).includes("Temporary note"));
    await host.command({ sessionID: "test-grant", action: "done" });
    await assert.rejects(
      cli("__host_browser", {
        sessionID,
        action: "navigate",
        url: "http://127.0.0.1:1",
        privateDeadline: Date.now() - 1,
      }),
      /private_navigation_expired/,
    );
    const restored = await cli("__host_browser", {
      sessionID,
      action: "script",
      script: "return document.body.innerText;",
    });
    assert.ok(JSON.stringify(restored).includes("Original native dashboard"));
  } finally {
    await host?.close();
    await cli("host_stop", { sessionID }).catch(() => {});
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await rm(state, { recursive: true, force: true });
  }
});
