import { setTimeout as delay } from "node:timers/promises";

export async function waitForHealth(
  url,
  { attempts = 120, timeout = 1000, retryDelay = 500 } = {},
) {
  for (let i = 0; i < attempts; i++) {
    const controller = new AbortController();
    // AbortSignal.timeout uses an unreferenced timer. A startup transport can
    // leave no other active handles, exiting Node with an unsettled await (13).
    // Keep this attempt alive until it completes or its deadline aborts it.
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(url, { signal: controller.signal });
      await response.body?.cancel();
      if (response.ok) return;
    } catch {
      // Startup connection failures and timeouts are retried within the budget.
    } finally {
      clearTimeout(timer);
    }
    if (i + 1 < attempts) await delay(retryDelay);
  }
  throw Error("Packaged service did not become healthy");
}
