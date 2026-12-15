# Managed data feeds

This optional Linux / Node 22+ process runs **on the rendering computer**. It wraps the
existing supported agent-side HTTPS JSON fetch → `set_component_data` path. It
updates data on an already approved component (or named slot), never source,
drafts, navigation, pairing, or credentials. There is no new public fetch proxy,
provider SDK, credential store, or service installed automatically.

## Start a feed

Use the existing `canvas display_control` commands `get_canvas` and
`read_component` to obtain the approved component ID and version. Save a private
configuration outside the repository, substituting absolute paths and those IDs:

```json
{
  "version": 1,
  "binary": "/absolute/path/to/canvas",
  "nativeStateDirectory": "/absolute/path/to/.nova-local/displays/kitchen",
  "stateDirectory": "/absolute/path/to/.nova-local/displays/kitchen/feeds",
  "feeds": [{
    "id": "weather",
    "componentID": "APPROVED-COMPONENT-ID",
    "componentVersion": 1,
    "url": "https://provider.example/forecast?location=example",
    "headersEnv": {"Authorization": "EXISTING_WEATHER_AUTH"},
    "fields": {
      "temperature": "/current/temperature",
      "condition": "/current/condition",
      "hourly": "/hourly"
    },
    "observedAt": "/current/observedAt",
    "intervalMs": 60000,
    "staleAfterMs": 180000
  }]
}
```

`EXISTING_WEATHER_AUTH` is an environment-variable **name**, not its value. Its
existing value is the full authorization header (for example `Bearer …`). Omit
`headersEnv` for a public feed. Never put credentials in URLs, authored source,
fields, shell arguments, or the configuration. Header values are resolved only
inside the native process. Redirects are rejected so credentials cannot follow
an upstream redirect. Only Authorization, X-API-Key, and API-Key headers are
supported. Responses are bounded to 256 KiB; field-selected output to 24 KiB.
Sensitive field names and known credential values are rejected in selected data.
Only selected public observations should be mapped; this is not a semantic
classifier for all confidential provider data.

```sh
node LocalConnector/feeds/run.mjs /absolute/path/to/private-feeds.json
# One fetch/delivery cycle for setup verification:
node LocalConnector/feeds/run.mjs /absolute/path/to/private-feeds.json --once
```

Keep the process running under an existing user-approved supervisor if desired.
This change does not install or start one. SIGINT/SIGTERM cancels pending fetches
and native CLI children. The configured native state directory must refer to the
intended screen; feeds have no implicit default screen. Feed state must be its
`feeds/` subdirectory so `canvas display-doctor --screen NAME` can discover `status.json`. The process
writes cache/status atomically with mode 0600 in a mode-0700 directory. An OS lock
(using `/usr/bin/flock` from util-linux) prevents two runners using that directory
and is released automatically on process death. Keep `runner.lock` in place: it
is an inert lock file, not a stale PID marker. Never unlink it while runners may
be active. The reusable manager itself is portable; this runner currently requires
Linux for reliable process-lifetime locking.

## Freshness and recovery

Each named feed has one cached, field-selected observation. Polling is
single-flight with a 15-second fetch/delivery deadline. Fetch failures preserve
cached observations, mark them stale, and back off exponentially with jitter up
to one hour. Delivery failures have separate backoff up to one minute. Cached
observations loaded after restart are stale until a successful fetch. Invalid,
incompatible, future-dated, and oversized caches are ignored. A configuration
fingerprint prevents one provider/target's cache being reused for another.

`observedAt` is an optional JSON pointer to a provider ISO timestamp or Unix
**milliseconds**. Omit it when the provider offers no reliable timestamp. A
successful fetch does not prove a provider's data is current:
`observationFreshness` stays `unknown` without that timestamp. Known old source
observations stay stale even after successful HTTP responses. `fetchedAt` records
actual successful fetch time; the renderer's `data.now` is never used as evidence
of a new observation.

Delivery merges mapped fields into the existing component/slot data, preserving
unmanaged keys. A reserved `_canvasFeed` object carries `id`, `status`,
`fetchedAt`, `observedAt`, `staleAfterMs`, `ageMs`, `observationFreshness`, bounded
error codes and a delivery identity. A page can render a stale badge from this
object and derive age from `data.now - fetchedAt`. `status.json` additionally
reports delivery state (`pending`, `delivered`, `error`, `unknown`) and delivery
retry timing. It contains no provider URL, headers, payload, or native output.
While running it is refreshed after each tick (normally one second; a slow tick
can last fifteen seconds). The final stopped snapshot has `running:false` and null retry times; old
snapshots are not proof that a runner is alive.

Native writes use the current Canvas revision and explicit component version.
A changed/removed component is not silently retargeted: inspect the newly
approved component and update the private configuration. For a slot, also set
`slot` and `slotVersion`. Only one feed may own a given component/slot in a
configuration. Multiple feed deliveries are serialized to avoid racing the
shared workspace revision. Transient busy/offline/revision failures retry after
backoff. After uncertain delivery, read the actual component's delivery identity
before issuing another write. A receipt of `saved` proves saved data, not paint;
`paint` is the existing renderer receipt, not physical-frame proof.

The runner supports HTTPS JSON feeds such as weather/calendar JSON endpoints
that agents already fetch. It does not parse iCalendar, add OAuth consent, or
wrap raw SSE/WSS streams. Existing direct browser feeds continue unchanged.
Programmatic adapters can reuse `ManagedFeed` with an abort-aware loader and
publisher; keep provider authentication and projection on the host.

## Isolated regression checks

```sh
node --test LocalConnector/feeds/*.test.mjs
```

Tests use temporary state, synthetic HTTP responses, an ephemeral loopback HTTP
server, and a fake native CLI. They cover cache restart/corruption/versioning,
provider freshness, HTTP failure/backoff/reconnection, bounds/credential
suppression, timeout/cancellation, revision/version fencing, uncertain delivery
reconciliation, process cleanup, concurrent-runner exclusion, and crash lock recovery. They do not contact a production provider,
control a live screen, or establish physical-device results.
