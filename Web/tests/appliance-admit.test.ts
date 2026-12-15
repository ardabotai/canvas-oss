import { afterEach, expect, it, vi } from "vitest";
import { admitApplianceOwner } from "../lib/appliance-admit";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("mints a cast launch ticket without browser proof", async () => {
  const fetchMock = vi.fn(async () =>
    Response.json({ ticket: "t".repeat(43), appID: "1234ABCD" }),
  );
  vi.stubGlobal("fetch", fetchMock);
  await expect(admitApplianceOwner(AbortSignal.timeout(1000))).resolves.toBe(
    "t".repeat(43),
  );
  expect(fetchMock).toHaveBeenCalledWith(
    "/control/local/launch-ticket",
    expect.objectContaining({ method: "POST" }),
  );
});

it("fails closed when launch admission is unavailable", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("no", { status: 503 })),
  );
  await expect(admitApplianceOwner(AbortSignal.timeout(1000))).rejects.toThrow(
    /Could not connect/,
  );
});
