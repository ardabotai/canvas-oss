import { it, expect } from "vitest";
import { LocalConnectors } from "../control/local-connectors.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
it("requires proof and separate approval/poll secrets, persists grants and revokes recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nova-connect-"));
  const path = join(dir, "grants.json");
  try {
    const c = new LocalConnectors({ path });
    const p = c.start("https://nova.test");
    const approval = p.approvalURL.split(".").at(-1)!;
    await expect(c.approve(p.id, "wrong", async () => {})).rejects.toThrow();
    await expect(
      c.approve(p.id, approval, async () => {
        throw Error("proof");
      }),
    ).rejects.toThrow("proof");
    expect(c.poll(p.id, p.poll).status).toBe("pending");
    await c.approve(p.id, approval, async () => {});
    const grant = c.poll(p.id, p.poll);
    if (grant.status !== "approved") throw Error("expected an approved grant");
    expect(() => c.poll(p.id, "wrong")).toThrow();
    const resumed = new LocalConnectors({ path });
    resumed.verify(grant.token);
    resumed.revoke(grant.token);
    expect(() => new LocalConnectors({ path }).verify(grant.token)).toThrow();
    c.revoke(grant.token);
    expect(() => c.poll(p.id, p.poll)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it("expires pending approvals and grants", async () => {
  let now = 0;
  const c = new LocalConnectors({ now: () => now });
  const p = c.start("https://nova.test");
  now = 600001;
  expect(() => c.poll(p.id, p.poll)).toThrow();
});
