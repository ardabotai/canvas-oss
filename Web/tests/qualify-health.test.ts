import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";

// A child process is essential: Vitest's own handles hide early Node exit 13.
it("keeps startup health deadlines alive, retries, and fails normally", () => {
  const helper = new URL("../script/wait-for-health.mjs", import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import assert from 'node:assert/strict';
    import { waitForHealth } from ${JSON.stringify(helper)};
    let calls = 0;
    globalThis.fetch = (_url, { signal }) => {
      calls++;
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    await assert.rejects(waitForHealth('http://127.0.0.1/healthz', {
      attempts: 2, timeout: 20, retryDelay: 1,
    }), /Packaged service did not become healthy/);
    assert.equal(calls, 2);
    let canceled = 0;
    globalThis.fetch = async () => ({
      ok: ++calls === 4, body: { cancel: async () => { canceled++; } },
    });
    await waitForHealth('http://127.0.0.1/healthz', { retryDelay: 1 });
    assert.equal(canceled, 2);
    console.log('health regression passed');
  `,
    ],
    { encoding: "utf8", timeout: 5000 },
  );
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout).toContain("health regression passed");
});
