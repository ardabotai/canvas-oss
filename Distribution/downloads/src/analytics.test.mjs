import assert from "node:assert/strict";
import test from "node:test";

import {
  captureDownloadStarted,
  downloadStartedPayload,
  handleDownloadRequest,
  NATIVE_TARGETS,
  parseDownloadPath,
  posthogConfig,
  shouldCaptureDownload,
} from "./analytics.mjs";

const ARCHIVE = "nova-cast-0.4.0-aarch64-apple-darwin.tar.gz";
const DOWNLOAD_URL = `https://downloads.ardabot.ai/${ARCHIVE}`;

function assetEnv(status = 200, extras = {}) {
  return {
    ASSETS: {
      fetch: async () => new Response("archive-bytes", { status }),
    },
    ...extras,
  };
}

test("posthogConfig is null until a token is present", () => {
  assert.equal(posthogConfig({}), null);
  assert.equal(posthogConfig({ POSTHOG_PROJECT_TOKEN: "" }), null);
  assert.equal(posthogConfig({ POSTHOG_PROJECT_TOKEN: "   " }), null);
  assert.equal(posthogConfig({ POSTHOG_PROJECT_TOKEN: 12 }), null);
  assert.deepEqual(posthogConfig({ POSTHOG_PROJECT_TOKEN: " phc_test " }), {
    token: "phc_test",
    host: "https://us.i.posthog.com",
  });
  assert.deepEqual(
    posthogConfig({
      POSTHOG_PROJECT_TOKEN: "phc_test",
      POSTHOG_HOST: "https://us.i.posthog.com/",
    }),
    { token: "phc_test", host: "https://us.i.posthog.com" },
  );
});

test("parseDownloadPath reads artifact, rust target/arch, and version", () => {
  for (const target of NATIVE_TARGETS) {
    const artifact = `nova-cast-0.4.0-${target}.tar.gz`;
    assert.deepEqual(parseDownloadPath(`/${artifact}`), {
      artifact,
      target,
      arch: target,
      version: "0.4.0",
    });
  }
  assert.deepEqual(
    parseDownloadPath("/nova-cast-0.4.0-rc.1-x86_64-pc-windows-msvc.zip"),
    {
      artifact: "nova-cast-0.4.0-rc.1-x86_64-pc-windows-msvc.zip",
      target: "x86_64-pc-windows-msvc",
      arch: "x86_64-pc-windows-msvc",
      version: "0.4.0-rc.1",
    },
  );
});

test("parseDownloadPath ignores index, metadata, and unknown files", () => {
  for (const path of [
    "/",
    "/index.html",
    "/latest.json",
    "/SHA256SUMS",
    "/SKILL.md",
    "/nova-cast-cli-0.1.4.tar.gz",
    "/nested/nova-cast-0.4.0-aarch64-apple-darwin.tar.gz",
    "/nova-cast-0.4.0-unknown-target.tar.gz",
    "/..%2fnova-cast-0.4.0-aarch64-apple-darwin.tar.gz",
  ]) {
    assert.equal(parseDownloadPath(path), null, path);
  }
});

test("shouldCaptureDownload is GET 200 archive only", () => {
  const download = parseDownloadPath(`/${ARCHIVE}`);
  const ok = new Response(null, { status: 200 });
  assert.equal(
    shouldCaptureDownload(new Request(DOWNLOAD_URL), ok, download),
    true,
  );
  assert.equal(
    shouldCaptureDownload(new Request(DOWNLOAD_URL, { method: "HEAD" }), ok, download),
    false,
  );
  assert.equal(
    shouldCaptureDownload(
      new Request(DOWNLOAD_URL, { headers: { range: "bytes=0-1" } }),
      ok,
      download,
    ),
    false,
  );
  assert.equal(
    shouldCaptureDownload(new Request(DOWNLOAD_URL), new Response(null, { status: 404 }), download),
    false,
  );
  assert.equal(shouldCaptureDownload(new Request(DOWNLOAD_URL), ok, null), false);
});

test("downloadStartedPayload stays lean and anonymous", () => {
  const download = parseDownloadPath(`/${ARCHIVE}`);
  const payload = downloadStartedPayload("phc_test", download, "anon-1");
  assert.equal(payload.event, "download_started");
  assert.equal(payload.api_key, "phc_test");
  assert.equal(payload.distinct_id, "anon-1");
  assert.deepEqual(payload.properties, {
    artifact: ARCHIVE,
    target: "aarch64-apple-darwin",
    arch: "aarch64-apple-darwin",
    version: "0.4.0",
    $process_person_profile: false,
    $ip: null,
  });
});

test("captureDownloadStarted does not fetch without a token", async () => {
  let called = 0;
  const ok = await captureDownloadStarted(
    {},
    parseDownloadPath(`/${ARCHIVE}`),
    { fetch: async () => { called += 1; return new Response("{}", { status: 200 }); } },
  );
  assert.equal(ok, false);
  assert.equal(called, 0);
});

test("captureDownloadStarted posts download_started to the configured host", async () => {
  const seen = [];
  const ok = await captureDownloadStarted(
    { POSTHOG_PROJECT_TOKEN: "phc_test", POSTHOG_HOST: "https://us.i.posthog.com" },
    parseDownloadPath(`/${ARCHIVE}`),
    {
      randomId: () => "anon-download",
      fetch: async (url, init) => {
        seen.push({ url, body: JSON.parse(init.body) });
        return new Response("{}", { status: 200 });
      },
    },
  );
  assert.equal(ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://us.i.posthog.com/i/v0/e/");
  assert.equal(seen[0].body.event, "download_started");
  assert.deepEqual(Object.keys(seen[0].body.properties).sort(), [
    "$ip",
    "$process_person_profile",
    "arch",
    "artifact",
    "target",
    "version",
  ]);
});

test("handleDownloadRequest no-ops analytics when the token is missing", async () => {
  const pending = [];
  const response = await handleDownloadRequest(
    new Request(DOWNLOAD_URL),
    assetEnv(),
    { waitUntil(promise) { pending.push(promise); } },
  );
  assert.equal(response.status, 200);
  assert.equal(pending.length, 0);
});

test("handleDownloadRequest captures after a successful archive GET", async () => {
  const pending = [];
  const seen = [];
  const response = await handleDownloadRequest(
    new Request(DOWNLOAD_URL),
    assetEnv(200, { POSTHOG_PROJECT_TOKEN: "phc_test" }),
    { waitUntil(promise) { pending.push(promise); } },
    {
      randomId: () => "anon-download",
      fetch: async (url, init) => {
        seen.push({ url, body: JSON.parse(init.body) });
        return new Response("{}", { status: 200 });
      },
    },
  );
  assert.equal(response.status, 200);
  assert.equal(pending.length, 1);
  await pending[0];
  assert.equal(seen[0].body.properties.artifact, ARCHIVE);
  assert.equal(seen[0].body.properties.target, "aarch64-apple-darwin");
  assert.equal(seen[0].body.properties.version, "0.4.0");
});

test("handleDownloadRequest does not capture index or metadata GETs", async () => {
  const pending = [];
  await handleDownloadRequest(
    new Request("https://downloads.ardabot.ai/latest.json"),
    assetEnv(200, { POSTHOG_PROJECT_TOKEN: "phc_test" }),
    { waitUntil(promise) { pending.push(promise); } },
    { fetch: async () => { throw new Error("should not capture"); } },
  );
  assert.equal(pending.length, 0);
});
