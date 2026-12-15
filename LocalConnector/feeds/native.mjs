import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fail } from "./managed.mjs";

// Never log child output: a native failure may contain private request details.
export function nativeControl({ binary, stateDirectory, env = process.env }) {
  return (name, args, signal) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) return reject(fail("cancelled"));
      const child = spawn(binary, ["display_control"], {
        env: { ...env, NOVA_LOCAL_STATE_DIR: stateDirectory },
        stdio: ["pipe", "pipe", "ignore"],
      });
      const chunks = [];
      let bytes = 0,
        settled = false;
      const done = (error, result) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", cancel);
        error ? reject(error) : resolve(result);
      };
      let killTimer;
      const cancel = () => {
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
        done(
          fail(name === "set_component_data" ? "unknown_outcome" : "cancelled"),
        );
      };
      signal.addEventListener("abort", cancel, { once: true });
      child.on("error", () => done(fail("delivery_failed")));
      child.stdout.on("data", (chunk) => {
        if (settled) return;
        bytes += chunk.length;
        // Match the relay result-envelope limit, independently of request size.
        if (bytes > 6_500_000) {
          child.kill("SIGKILL");
          done(fail("delivery_failed"));
          return;
        }
        chunks.push(chunk);
      });
      child.on("close", () => {
        clearTimeout(killTimer);
        if (settled) return;
        try {
          // Decode once so UTF-8 code points split across pipe chunks survive.
          const result = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
          if (result.ok !== true)
            return done(
              fail(
                result.error?.code === "unknown_outcome"
                  ? "unknown_outcome"
                  : "delivery_failed",
              ),
            );
          done(null, result.result);
        } catch {
          done(
            fail(
              name === "set_component_data"
                ? "unknown_outcome"
                : "delivery_failed",
            ),
          );
        }
      });
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify({ name, args }));
    });
}
export function canvasPublisher(control, config) {
  return async (data, signal) => {
    const canvas = await control("get_canvas", {}, signal);
    const component = await control(
      "read_component",
      { componentID: config.componentID },
      signal,
    );
    const target = config.slot ? component.slots?.[config.slot] : component;
    if (!target || component.version !== config.componentVersion)
      throw fail("target_changed");
    if (
      config.slot &&
      config.slotVersion !== undefined &&
      target.version !== config.slotVersion
    )
      throw fail("target_changed");
    // Reconcile uncertain delivery before another mutation. No blind retry.
    if (target.data?._canvasFeed?.deliveryID === data._canvasFeed.deliveryID)
      return;
    const result = await control(
      "set_component_data",
      {
        operationID: `feed-${randomUUID()}`,
        expectedRevision: canvas.revision,
        componentID: config.componentID,
        ...(config.slot ? { slot: config.slot } : {}),
        data,
        merge: true,
      },
      signal,
    );
    if (!["paint", "saved"].includes(result?.receipt))
      throw fail("unknown_outcome");
  };
}
