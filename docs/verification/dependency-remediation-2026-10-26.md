# ConnectionService dependency remediation — 2026-10-26

User-authorized local remediation of advisories found while enabling the isolated
control suite. No production service, deployment or security setting changed.

## Minimal version changes

| Package | Before | After | Reason |
|---|---|---|---|
| bandit | 1.12.5 | 1.14.0 | Patched release for the reported HTTP parsing, HTTP/2 resource handling and WebSocket advisories |
| plug_crypto | 2.2.0 | 2.2.1 | Patched wrong-typed argument handling that can expose secret values in exception logs |
| thousand_island | 1.5.0 | 1.6.0 | Required by Bandit 1.14.0 (`~> 1.6`) |

All other locked versions remain unchanged. `mix.exs` raises the Bandit floor
from `~> 1.12` to `~> 1.14`; `mix.lock` records package checksums. Only these
three packages were unlocked. Keeping Thousand Island 1.5.0 initially produced
an explicit solver incompatibility, so its required update is included.

The [official Bandit advisory](https://github.com/mtrudel/bandit/security/advisories/GHSA-7gfj-7gvq-3xqj)
identifies 1.14.0 as patched for cookie-header allocation amplification.
The [Erlang Ecosystem Foundation advisory](https://cna.erlef.org/cves/CVE-2026-105963.html)
identifies plug_crypto versions below 2.2.1 as affected by wrong-typed argument
logging. [Bandit package](https://hex.pm/packages/bandit/1.14.0) and
[plug_crypto package](https://hex.pm/packages/plug_crypto/2.2.1) were checked.

## Passed checks

| Command | Result |
|---|---|
| `mix hex.audit` | Exit 0: no retired or security advisory packages found |
| `mix format --check-formatted` | Passed |
| `mix compile --warnings-as-errors` | Passed |
| `mix test` | 34 passed, 2.0 seconds; test configuration disables the server |
| `Web: pnpm exec vitest run tests/control.test.ts` | All 22 passed, 7.68 seconds including startup; real isolated loopback ConnectionService |

Control coverage includes owner/agent authority, malformed requests, room and
receipt bounds, revocation, queued work, and persistence/reconciliation across
complete service restarts. This rerun supersedes the earlier missing-Elixir
blocker for all 22 tests, including the 18 service-dependent tests.

Logs: `$TMPDIR/canvas-task3-elixir-remediation-fetch.log`,
`$TMPDIR/canvas-task3-elixir-remediation-audit.log`,
`$TMPDIR/canvas-task3-elixir-remediation-native.log`, and
`$TMPDIR/canvas-task3-control-remediated.log`.

## Reproduction environment

The existing temporary runtime is Elixir 1.20.4 / Erlang OTP 29, extracted from
13 configured distro packages whose SHA-256 values matched the existing package
database. No system package installation was performed. Package URL/hash records
are `$TMPDIR/canvas-task3-elixir/urls.txt` and
`$TMPDIR/canvas-task3-elixir/verified-package-sha256.txt`.

Use these environment variables with the commands above (run Mix commands from
`Web/ConnectionService` and pnpm from `Web`):

```sh
export PATH=$TMPDIR/canvas-task3-elixir/root/usr/bin:$TMPDIR/canvas-task3-tools/node_modules/.bin:$PATH
export ERL_ROOTDIR=$TMPDIR/canvas-task3-elixir/root/usr/lib/erlang
export ERL_FLAGS='+S 2:2 +A 2'
export LD_LIBRARY_PATH=$TMPDIR/canvas-task3-elixir/root/usr/lib
export MIX_HOME=$TMPDIR/canvas-task3-elixir/mix
export HEX_HOME=$TMPDIR/canvas-task3-elixir/hex
export MIX_DEPS_PATH=$TMPDIR/canvas-task3-elixir/deps
export MIX_BUILD_PATH=$TMPDIR/canvas-task3-elixir/build
```

The two-scheduler cap keeps tests bounded. Runtime/cache/build output stays under
`/tmp`; the control suite creates and removes its own temporary state and
loopback services. The audit is a registry advisory snapshot on this date,
not a proof that the dependency graph has no vulnerabilities. No exploit or
production load test was run. Container/deployed runtime validation and rollout
remain separate requirements; no dependency release was deployed.
