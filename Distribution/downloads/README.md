# downloads.ardabot.ai

Cloudflare Worker `nova-cast-downloads` serves the public Canvas Cast CLI
archives. Static files live in `public/` (generated, not committed). Deploy
from this directory with Wrangler; see `Web/deploy/README.md`.

Install without sudo using `curl -fsSL https://downloads.ardabot.ai/install.sh | sh` on macOS/Linux or `irm https://downloads.ardabot.ai/install.ps1 | iex` on Windows x64. Override `NOVA_CAST_VERSION` (default `latest`; pins must be present in `latest.json`), `NOVA_CAST_INSTALL_DIR` (default `$HOME/.local/bin` or `%LOCALAPPDATA%\NovaCast\bin`), or `NOVA_CAST_BASE_URL` (default `https://downloads.ardabot.ai`); PowerShell also accepts `-Version`, `-InstallDir`, and `-BaseUrl` when running the saved script. Refresh the shell after PATH changes. Uninstall with `NOVA_CAST_UNINSTALL=1 sh install.sh` / `sh install.sh --uninstall`, or `./install.ps1 -Uninstall` (also `NOVA_CAST_UNINSTALL=1` in the environment). Both metadata and `SHA256SUMS` must match before installation; Chrome/Chromium is required for casting. Shell JSON parsing uses Python 3 when present and a scoped POSIX awk JSON parser otherwise, without jq. Packaging copies the canonical `Distribution/install.sh` and `Distribution/install.ps1` into `public/` alongside `latest.json`, so the existing Wrangler deploy serves both installers. macOS beta binaries are unsigned; only if Gatekeeper blocks an already verified binary, remove its quarantine with `xattr -d com.apple.quarantine "$HOME/.local/bin/nova-cast"`. PSScriptAnalyzer warnings about ShouldProcess/confirmation are non-blocking: the installer deliberately performs the requested user-scoped install/uninstall without an interactive prompt; CI rejects all Error-severity findings.

## PostHog

Anonymous `download_started` fires when a user starts a published
binary/archive download (index links and direct archive URLs). Lean properties
only: `artifact`, `target` / `arch` (Rust triple), `version`. No IP, user
agent, cookies, or other PII. `$process_person_profile` is false and `$ip` is
null.

PostHog is initialized only when `POSTHOG_PROJECT_TOKEN` is set. A deploy
without the secret still serves files.

| Binding | Kind | Value |
| --- | --- | --- |
| `POSTHOG_HOST` | wrangler `vars` | `https://us.i.posthog.com` |
| `POSTHOG_PROJECT_TOKEN` | wrangler secret | your PostHog project token |

Do not commit the real token. Put it in a secret (or gitignored `.dev.vars`
for local `wrangler dev`):

```sh
cd Distribution/downloads
npx wrangler secret put POSTHOG_PROJECT_TOKEN
```

Local file (gitignored):

```
POSTHOG_PROJECT_TOKEN=
```

Copy `.dev.vars.example` to `.dev.vars` and fill the token locally. Tests:

```sh
node --test Distribution/downloads/src/*.test.mjs
```
