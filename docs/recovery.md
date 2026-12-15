# Last approved canvas recovery

The native host launches Chrome with a new disposable profile on every start and
renderer recovery, on all platforms. Cookies, login sessions, arbitrary browser
storage and unapproved drafts are never restored from an earlier profile.
Only the separately stored approved workspace checkpoint is retained at
`NOVA_LOCAL_STATE_DIR/host/<session>/appliance-profile-v1-<origin-hash>.approved.json`.
The filename remains compatible with existing checkpoints; older persistent
Chrome profile directories are neither opened nor deleted automatically.
A new display pairing generation selects a different session, so revocation or
re-pairing cannot inherit the old generation's board. An unchanged claim keeps
its session ID for approved-checkpoint continuity.

Recovery builds on the existing committed appliance workspace. The matching Web
app now waits for the native host's durable acknowledgement before reporting a
save/publication/state update as successful. The host validates a bounded v2
workspace, scopes it to the session and presentation, fsyncs a private temporary
file and atomically renames it to the scoped `*.approved.json` checkpoint. Draft,
credential and candidate fields are excluded. The browser localStorage mirror
is best effort once that native acknowledgement succeeds; without the native
bridge, browser-only behavior still requires the original localStorage save.
This extra checkpoint is necessary: killing Chrome immediately after a
localStorage write can lose that write even though JavaScript returned success.

Every app load and same-browser reload awaits a fresh scoped native checkpoint
read before restoring the board. The latest native workspace is also passed
in memory, so browser quota errors cannot hide an acknowledged native save.
Ambiguous acknowledgement timeouts freeze further writes until reload reconciles
the durable revision. Native revision fencing rejects changed same-revision or
stale snapshots; identical acknowledgements are idempotent. Binding events are
fenced to the owned CDP session and the exact top-level appliance execution
context, with a per-launch nonce. CDP pipe EOF closes pending calls and channels
promptly without replaying commands, allowing the worker to recover a crashed
Chrome process. The display supervisor checks worker liveness independently of
viewport reports, including old receivers that provide no viewport.

The existing board is written only after publication validation and by
acknowledged component state/data updates.
Drafts and validating candidates stay in memory and are never recovery sources.
Saved source, supplied data, `nova.setState` state and their revisions survive;
arbitrary DOM mutations, timers, media playback, browser scripts and unsaved form
input do not. The existing read-only offline board remains available within a
running browser after its service worker caches assets. Each fresh native Chrome
launch needs the hosted app; its browser cache is deliberately not recovered.

Restored content displays **Content may be stale. Data freshness is unknown.**
The warning remains after reconnecting, painting, state changes and clock updates.
Those events do not prove that observations are current. Publishing a new
component version replaces that component's recovery marker. Managed-feed
freshness is separately observable; a partial data update does not make every
observation or nested slot in a saved board fresh. `get_canvas` and the appliance
host snapshot report recovery status and the original saved timestamp, without
source, credentials or browser storage contents.

Corrupted, oversized or incompatible records fail closed and remain in storage
for explicit recovery rather than being silently replaced with a draft. An
unreadable native checkpoint is explicitly unavailable; an older valid browser
mirror may still render with a stale warning, without claiming it is the latest
durable state. A fresh Chrome process has no prior browser mirror to fall back to.
Host checkpoints contain authored source/data/state and must remain private;
do not commit or attach that directory. Stopping the renderer keeps its approved
checkpoint for the next start and removes only its disposable Chrome profile.

## Isolated checks

From `Web`, run `pnpm exec vitest run tests/recovery.test.ts
tests/recovery-browser.test.ts` and `pnpm typecheck`. The browser check uses an
ephemeral profile and localhost fixture, crashes its synthetic renderer, reopens
the profile, and exercises the actual offline ComponentFrame with saved state,
data, malformed records and incompatible schemas. It does not contact the live
control service or a physical frame.

Run `cargo test --manifest-path LocalConnector/cli/Cargo.toml recovery` for
checkpoint/session fencing. After building the native `canvas` binary, run
`NOVA_HOST_CHROME=/path/to/chrome node LocalConnector/host/tests/recovery-e2e.mjs`.
That test uses a synthetic appliance and a temporary native state directory. On
Linux it verifies the exact worker-child/profile relationship before abruptly
terminating that test's Chrome, then verifies native recovery and a clean host
restart with no prior cookies, login storage or unapproved draft storage. Tests never signal a live service. The synthetic native fixture checks
the native fsync acknowledgement, immediate whole-Chrome SIGKILL, lost-ack
same-context reload reconciliation and corrupted-checkpoint reporting; the Web
test checks the real board renderer and schema layer. Neither establishes
physical-device recovery results.

## Rollout

Durable acknowledged saves require the matching native host and Web app. An old
hosted Web app does not call the new bridge and therefore has only its browser
profile's ordinary persistence guarantees within that browser lifetime; it cannot
recover across native browser restarts. Install neither half on the live
renderer as part of these tests. Re-establishing or replacing sessions and any
live rollout remain separate operator actions.

Checkpoint acknowledgement also waits for the replacement directory entry to be
persisted: Unix syncs the parent directory after rename; Windows uses a
write-through replacement. A publication/sync error is an unknown outcome and
freezes further browser writes until reload. Retrying an identical checkpoint
repeats the durability barrier instead of treating its visibility as proof of
durability. These barriers depend on the filesystem and storage honoring flush
requests; synthetic tests do not simulate physical power loss.
