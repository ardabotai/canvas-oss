import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeControl, canvasPublisher } from "./native.mjs";

async function fixture(t, source) {
  const directory = await mkdtemp(join(tmpdir(), "canvas-feed-response-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binary = join(directory, "canvas");
  await writeFile(binary, `#!/usr/bin/env node\n${source}`, { mode: 0o700 });
  return { directory, call: nativeControl({ binary, stateDirectory: directory }) };
}

test("managed delivery accepts valid large Unicode component reads", async (t) => {
  const { directory, call } = await fixture(t, `
    let input = "";
    process.stdin.on("data", b => input += b);
    process.stdin.on("end", () => {
      const request = JSON.parse(input);
      let result;
      if (request.name === "get_canvas") result = {revision: 4};
      else if (request.name === "read_component") result = {version: 1, source: "界".repeat(180000), data: {}};
      else { require("fs").writeFileSync(process.env.NOVA_LOCAL_STATE_DIR + "/delivered", JSON.stringify(request)); result = {receipt: "paint"}; }
      process.stdout.write(JSON.stringify({ok: true, result}));
    });
  `);
  const publish = canvasPublisher(call, { componentID: "approved", componentVersion: 1 });
  await publish({temperature: 10, _canvasFeed: {deliveryID: "fixture"}}, new AbortController().signal);
  const delivered = JSON.parse(await readFile(join(directory, "delivered")));
  assert.equal(delivered.name, "set_component_data");
  assert.equal(delivered.args.expectedRevision, 4);
  assert.equal(delivered.args.data.temperature, 10);
});

test("native response preserves UTF-8 split across pipe chunks", async (t) => {
  const { call } = await fixture(t, `
    const bytes = Buffer.from(JSON.stringify({ok:true,result:{text:"界😀"}}));
    const split = bytes.indexOf(Buffer.from("界")) + 1;
    process.stdout.write(bytes.subarray(0, split));
    setTimeout(() => process.stdout.end(bytes.subarray(split)), 30);
  `);
  assert.deepEqual(await call("read_component", {}, new AbortController().signal), {text: "界😀"});
});

test("native response remains bounded at the relay envelope size", async (t) => {
  const { call } = await fixture(t, `process.stdout.write(Buffer.alloc(6500001, 32));`);
  await assert.rejects(call("read_component", {}, new AbortController().signal), {code: "delivery_failed"});
});
