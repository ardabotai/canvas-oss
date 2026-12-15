# Canvas

Shared React and TypeScript renderer for the [browser client](../Web/README.md)
and standalone display surfaces. Start with the [repository quick start](../README.md)
to pair a real browser. The commands here build the isolated renderer from this directory.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm exec playwright install chromium webkit
pnpm e2e
pnpm coverage
pnpm bench
```

The [component catalog](src/components/component-library.json) lists the public
exports of `@nova/components`. Update it when changing the exported kit.
The build writes both catalogs into `dist/` and needs no Swift checkout.
Four optional Playwright adapter specs require the separate `Sources/LensNextApp`
directory. The standalone test configuration excludes them when it is absent.

The build emits `dist/index.html` and `dist/artifact.html`. Copy **all of `dist/`** into the app's Canvas resources. Scripts are classic IIFEs with relative asset paths; no development server or module loader is required. `assets/esbuild.wasm` is required by the generated surface.

## Native bridge

- Main WebView: call `window.lensNext.update({scene,catalog,status,transcript,reply,mode,nativeChrome})`. Any subset is accepted. `nativeChrome:true` hides the browser command input, shortcut footer and duplicated top status while preserving header navigation and conversation text. Stale scene revisions are ignored. Main UI owns no audio behavior.
- Separate nonpersistent artifact WebView: call `window.lensNext.artifact({artifact,sceneRevision,instanceID,params?,data?})`. The component contract is `export default function View({params,data,actions})`. Allowed imports are `react`, `react-dom/client`, `d3`, `three`; JSX's internal `react/jsx-runtime` is bundled too. No package installation occurs.
- `actions.setParams(object)` requests the registered `set_params` action. `actions.request(name, object)` requests another declared action. These emit `{type:'action.request',payload:{instanceID,definitionVersion,action,parameters}}`; the native broker must validate identity, current scene, declared authority, action semantics, source URL and parameter schema again.
- Other outbound messages: `{type:'intent',payload:{text}}`, `{type:'ready',payload:{surface:'canvas'|'artifact'}}`, `{type:'render.receipt',payload:{sceneRevision,instanceID?,artifactID?,status:'paint'|'error',message?}}`, and `{type:'render.heartbeat',payload:{sceneRevision,instanceID,artifactID}}` every second after a generated paint.
- Both canvas surfaces report `{type:'input.focus',payload:{editing:boolean}}` when a text field, select or contenteditable acquires/loses focus, including removal of a focused node. The host uses this harmless flag to avoid stealing Space for push-to-talk while the user edits; it grants no authority.
- Authored actions: `source.open` with `{url,sourceID?}`, `timer.pause/resume/cancel` with `{}`, `saved.open` with `{definitionID}`. Native source opening owns browser navigation/playback; discovery never autoplays.
- Spotify is the authored `music` renderer for definition `spotify`, backed by the retained native provider surface. Pass `media` observations with the current track in `nowPlaying`, requested album/playlist in `currentCandidate`, and demonstrated controls in `availableControls`. Native observations refresh once per second; the canvas never invents progress or claims playback from a requested action. Same-session command/page regressions are ignored independently of scene revisions.
- Spotify search emits `media.request` with `action:'search'` and optional `kind`, while library browsing uses `action:'library',library:true`. Neither starts music. Explicit selection sends a validated native candidate ID, session ID and command revision. Provider sign-in uses `media.connect`; cookies, provider DOM and media remain outside this renderer. Generated artifacts cannot declare media or account actions.

The generated runtime compiles with bundled esbuild-wasm, renders representative examples with its action helpers disabled, then renders current parameters before emitting a useful-paint receipt. Same source/id updates reuse the mounted React tree. Compile/render errors are reported; native host owns retention, failed-update rollback, crash recovery and a timeout/watchdog in a separate process. A generated script is untrusted: renderer checks and helper API restrictions are conveniences, never the authority boundary.

Production artifact CSP requires only offline resource loading (`connect-src lens-resource:`), bundled scripts plus compiled blob scripts (`script-src lens-resource: blob: 'wasm-unsafe-eval'`), local styles and data/blob images. Block navigation, external requests, frames, popups and arbitrary native messages in the host. The development HTML uses `'self'` for its local test server. Neither needs `'unsafe-eval'`.

## Verification

Unit tests cover scene revision ordering, focus/split/grid selection, action identity, JSON validation, artifact contracts and URL/import allowlists. Playwright runs Chromium and WebKit with an explicitly mocked native bridge; it covers silent authored interactions, weather/timers/saved views, offline compilation, parameter reuse, representative example failure, source/action denial, CSP network denial and post-paint runtime errors. These browser checks do not establish microphone behavior or WKWebView custom-scheme/package integration; those are native app checks.

Coverage is scoped to the deterministic policy modules; renderer interaction coverage is exercised through Playwright, not included in that percentage. The benchmark writes `reports/scene-benchmark.json` and measures 30 warmed authored scene updates in each browser using double-animation-frame receipts. It excludes recognition, Jev/Gateway, source fetches, native bridge transport and physical display timing.
