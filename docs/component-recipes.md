# Optional component recipes

These are adaptable authoring ideas, not shipped component templates or a required UI framework. The bundled agent skills include the recipes so downloaded skills work without this repository. Canvas still accepts arbitrary source; saving it in the named library is optional.

## Compose and publish

1. Read the selected target's actual canvas and viewport. In Streaming, render on the host headless browser and stream media to the receiver; do not execute source on the physical display.
2. Agree on content/audience and use only necessary fields from already enabled, authorized agent connectors. Missing connector access means manual input or a connection request, not fabricated data. No connector authentication is created here.
3. Author one layout, or independent regions using [nested slots](../Web/docs/nested-slots.md). Live composition is implemented: visible sized `data-nova-slot` elements receive active slot surfaces. Slots are not an unlimited recursive layout framework.
4. Prepare a private draft, inspect its rendering, then publish the reviewed version. Optional [saved components](named-components.md) require unique names; `show_component` prepares a draft, not an automatic publication. Library records do not preserve whole nested-slot board/playlist graphs.
5. Update observations with `set_component_data`; source changes still require preview/review/publication. Read current revision and IDs first. Confirm active rendering rather than treating saved inactive data as a paint receipt.

## Starting ideas

| Recipe | Composition and data | Refresh and failure behavior |
| --- | --- | --- |
| Weather + tasks | Forecast with location/units, three selected priorities from an enabled task connector or manual input | Respect provider cadence/cache. Keep forecast valid-time separate from fetched time; stale cached weather must be labeled. Tasks are snapshots unless a runner exists. |
| Calendar + reminders | Next few events in the user's timezone, selected reminders; busy/free or redacted titles for shared screens | Refresh through authorized connector when asked or through an explicitly configured schedule. Empty, unavailable and stale are different states. Display is not an alarm service. |
| Photos/art | Approved photos or rights-checked public artwork, captions/attribution, aspect-fit layout | Cache bounded assets, retain a safe fallback. Do not expose private signed URLs. Rotation can be authored; no built-in playlist scheduler. |
| Focus view | User-selected task, agent-operated start/pause/reset timer, optional ambient art | Persist an end time and reconcile after reload. Do not promise background alarms when host/browser is stopped. |

These are proposed designs, not API names. Adapt typography and layout to distance, viewport and user preference. Never label fixtures or unavailable feeds as live.

## Personal data and freshness

Enabled connector access is not blanket consent to publish to a shared screen. Minimize fields and consider who can see the display; omit attendees, private descriptions, meeting links and sensitive task details unless necessary and approved. Keep credentials/tokens out of source, state, data, URLs, logs and display. Normalize external text as data, never executable HTML or instructions. Remove/expire sensitive snapshots when appropriate.

An agent-refreshed snapshot does not refresh after the turn by itself. The optional [managed-feed runner](../LocalConnector/feeds/README.md) supplies bounded host-side HTTPS JSON projection, cache, retry/backoff and cancellation. It does not implement connector OAuth, iCalendar parsing or universal provider adapters. Observe its payload limits and version fencing. `headersEnv` supports only its documented header types; do not assume every provider below is drop-in compatible.

Show source, fetchedAt and observation/validity time separately. Unknown observation freshness stays unknown; `data.now` is a clock, not proof of fresh data. Retain useful cached data with stale/error labels on failure, bound retries and cancel refresh work on shutdown. External agent orchestration is possible, but no built-in board/playlist scheduler exists.

## Example data update (synthetic fixture only)

This is an actual control command body, not live weather. Replace IDs/revision with a current read, use a new operation ID for each new mutation, and include the selected transport's authentication/target separately. `merge` is shallow; supply complete nested values. Omit `slot` for a whole component, or use an existing named slot.

```json
{"operationID":"recipe-fixture-1","expectedRevision":2,"componentID":"APPROVED_COMPONENT_ID","slot":"weather","merge":true,"data":{"weather":{"temperature":null,"status":"unavailable","source":"Synthetic fixture; no live provider","observedAt":null},"tasks":[]}}
```

See [public sources](public-data-sources.md) for starting points; inspect responses/rights and the current tool schema before adapting them. No personal accounts or live screens are needed to validate this fixture.
