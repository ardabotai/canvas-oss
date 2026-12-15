/** Appliance / Cast Streaming presentation admits a fresh canvas without Turnstile. */
export async function admitApplianceOwner(signal: AbortSignal): Promise<string> {
  const response = await fetch("/control/local/launch-ticket", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    signal,
  });
  if (!response.ok) throw Error("Could not connect. Retrying…");
  const payload = (await response.json()) as { ticket?: unknown };
  if (typeof payload.ticket !== "string" || !payload.ticket)
    throw Error("Could not connect. Retrying…");
  return payload.ticket;
}
