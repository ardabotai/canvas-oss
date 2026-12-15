import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { ConnectionClient } from "../../Web/control/connection-client.ts";
import { CanvasOwnerAuth } from "./canvas-owner-auth.mjs";

test("real Canvas HTTP client preserves owner credential separation and fails closed on revocation/redirect", async (t) => {
  const ownerToken = "synthetic-owner-".repeat(4);
  const serviceSecret = "synthetic-service-".repeat(4);
  let requests = 0, revoked = 0, mode = "claimed", foreignRequests = 0;
  const foreign = createServer((req, res) => { foreignRequests++; res.end("not authorized"); });
  await new Promise(r => foreign.listen(0, "127.0.0.1", r));
  const service = createServer(async (req, res) => {
    requests++;
    assert.equal(req.url, "/internal/resume");
    assert.equal(req.headers.authorization, "Bearer " + serviceSecret);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    assert.deepEqual(JSON.parse(raw), { ownerToken });
    if (mode === "redirect") {
      res.writeHead(307, { location: `http://127.0.0.1:${foreign.address().port}/escape` });
      return res.end();
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, result: { claimed: mode === "claimed" } }));
  });
  await new Promise(r => service.listen(0, "127.0.0.1", r));
  t.after(async () => {
    service.closeAllConnections(); foreign.closeAllConnections();
    await Promise.all([new Promise(r=>service.close(r)),new Promise(r=>foreign.close(r))]);
  });
  const auth = new CanvasOwnerAuth({
    scope: ["synthetic-canvas-room", "fixture", "synthetic-host"], ownerToken,
    connectionClient: new ConnectionClient({ url: `http://127.0.0.1:${service.address().port}`, secret: serviceSecret }),
    onRevoke() { revoked++; },
  });
  await assert.rejects(auth.login(auth.user, "synthetic-agent-".repeat(4)), /owner_login_failed/);
  assert.equal(requests, 0);
  const grant = await auth.login(auth.user, ownerToken);
  assert.equal(await auth.valid(grant), true);
  mode = "revoked";
  assert.equal(await auth.valid(grant), false);
  assert.equal(revoked, 1);
  mode = "redirect";
  await assert.rejects(auth.login(auth.user, ownerToken), /owner_login_failed/);
  assert.equal(foreignRequests, 0);
});
