# Offline boards

After one successful service-worker installation, `/` and `/appliance` can reopen
the selected saved board without the origin (network failure or a server 5xx response). The worker caches only the public
offline document, its runtime and renderer assets. It never caches app documents,
API responses, previews, pairing or credentials, and never queues mutations.

The offline runtime reads the same validated local workspace as the live canvas.
Ordinary tabs use their session identity; appliance launches use their persisted
device identity. It does not enumerate another tab's boards. Saved content stays
on the device, has no interactive save controls, and displays its last save time
(or “time unknown” for old workspaces). Provider/source timestamps remain in the
data. A save time is not a claim that a forecast was freshly fetched.

Embedded provider media and remote assets are not available offline. A first-ever
launch, cleared/evicted browser storage, or an incomplete worker installation cannot
recover a board. Storage failure does not acknowledge a successful mutation.
Reconnect with “Try again”; existing pairing recovery remains authoritative.

Bump the worker cache version whenever changing the cached runtime set so updates
install an atomic new bundle before activation; old Nova offline caches are removed
on activation. Test with `pnpm --dir Web e2e board-reliability.spec.ts pwa.spec.ts`.
