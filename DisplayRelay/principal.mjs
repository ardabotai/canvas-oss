import { isIP } from "node:net";

// One observed IPv4 address or IPv6 /64. Reject ports, lists and arbitrary
// header values. IPv4-mapped IPv6 must not create a second admission identity.
export function networkPrincipal(address) {
  if (typeof address !== "string" || address.includes("%")) return null;
  const family = isIP(address);
  if (family === 4) return `v4:${address}`;
  if (family !== 6) return null;
  let normalized = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const halves = normalized.split("::");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const parts = halves.length === 2
    ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right]
    : left;
  const words = parts.map((part) => parseInt(part, 16));
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff)
    return `v4:${words[6] >> 8}.${words[6] & 255}.${words[7] >> 8}.${words[7] & 255}`;
  return `v6:${words.slice(0, 4).map((word) => word.toString(16).padStart(4, "0")).join(":")}/64`;
}

// Return an overrepresented network's newest slot; callers own capacity checks
// and generation-fenced cleanup. Works for media or another bounded transport.
export function admissionVictim(slots, requester) {
  const counts = new Map();
  for (const slot of slots)
    counts.set(slot.principal, (counts.get(slot.principal) || 0) + 1);
  const own = counts.get(requester) || 0;
  return slots.filter((slot) => slot.principal !== requester && counts.get(slot.principal) > own + 1)
    .sort((a, b) => counts.get(b.principal) - counts.get(a.principal) || b.sequence - a.sequence)[0];
}
