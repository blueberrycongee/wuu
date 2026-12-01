# Development

Run Wuu from a source checkout to change the Go core, Electron desktop, plugins, or clients. Commands below run from the repository root. Contribution and review rules are in [Contributing](../../../CONTRIBUTING.md).

## Set up the checkout

Use the Go version in [`go.mod`](../../../go.mod), Node from [`.node-version`](../../../.node-version), and npm. Desktop packages require Node 22 or newer. macOS packaging and the native Computer Use helper also require macOS with Xcode/Swift tooling.

```bash
make setup
make dev
```

Development uses `.wuu-dev/` in the checkout as its Wuu data directory, separating
configuration and runtime state from the installed app and other checkouts.
To intentionally use existing data, set an absolute `WUU_HOME`, for example
`WUU_HOME="$HOME/.wuu" make dev`. Shared-data dogfooding allows the development
build to change installed-app data; older builds may reject newer settings.
The override is also forwarded through the macOS LaunchServices launcher.

`make setup` installs locked dependencies for the desktop, shared client core, retained Web/Expo clients, plugin SDK, TypeScript plugins, protocol package, and docs site. It does not install the native phone toolchains or provision remote services.

`make dev` runs the desktop launcher. It builds the shared Web assets, native helper where applicable, and TypeScript plugin runtime bundles and the current Go core before starting Electron. The app uses that checkout's private `wuu-core`, not a separately installed `wuu` on `PATH`. Renderer changes use Vite updates; restart the launcher after changing Go, native helpers, or process-startup code so the running processes use the new build.

On macOS, `make dev` and `npm --prefix desktop run dev` enable Computer Use by default. Set `WUU_ENABLE_CUA_MAC=0` to disable it for a development run. `dev:direct` remains available to explicitly enable it. macOS Accessibility and Screen Recording permissions still apply.

On Linux, the development launcher builds the X11 Computer Use helper and enables
its bundled extension by default. Set `WUU_ENABLE_CUA_LINUX=0` to opt out. Build
only the helper with `npm --prefix desktop run build:cua-linux`; it uses the Go
toolchain and copies the XGB license into the package notices. Run in an X11
session with XTEST and XComposite available. Native Wayland control is not
supported. This does not change which platform installers are published.

macOS source launches preserve the invoking terminal's `PATH`, shell/toolchain
locations, and `WUU_<ID>_BINARY` overrides across LaunchServices. Packaged graphical
launches discover standard user install locations and, when needed, login-shell
paths. After installing a CLI while Wuu is running, use Settings → Agents → Refresh.

Desktop packages bundle a checksum-pinned ripgrep in `Resources/tools` and append that directory to the core's `PATH`, so search tools and agent shell commands have `rg` even when the system lacks it; an `rg` already on `PATH` takes precedence. `make dev` does not download it. Run `npm --prefix desktop run build:ripgrep` once to use the bundled copy in development; otherwise the core uses `rg` from `PATH`. The `glob` and `grep` tools require ripgrep and report an error if it is unavailable.

Local macOS Electron E2Es render in the background by default. Set
`WUU_E2E_VISIBLE=1` to watch a fixture that normally runs quietly. Tests that
need native focus, window ordering or screen capture require
`WUU_E2E_FOREGROUND=1` on a local Mac. CI allows these tests automatically.

After building the desktop, run
`WUU_E2E_FOREGROUND=1 npm --prefix desktop run test:e2e:settings-overlay`
when the test can take over your desktop. It exercises the real native Settings menu, not its hidden DOM measurement copy.
It checks visible bounds, painted pixels, hit targets, dismissal and focus,
Settings navigation with a running conversation and draft, and recovery when a
first-paint acknowledgement is lost. The synthetic backend needs no model or
account. Results, transport traces and separate shell/menu captures go to
`desktop/out/e2e/settings-overlay/`; `WUU_SETTINGS_OVERLAY_OUTPUT` overrides it.
Linux and hosted macOS CI run this gate; separate captures do not replace a
composed desktop screenshot or physical macOS acceptance.

The existing macOS focused-controls CI job also checks the Personal desktop
home, settings and action-permission UI with synthetic transport. After installing
the locked desktop, plugin and shared-client dependencies, reproduce it on macOS:

```bash
node scripts/build-personal-desktop.mjs --check
node desktop/scripts/build-personal-fixture.cjs
desktop/node_modules/.bin/electron desktop/scripts/personal-settings-e2e.cjs
clients/mobile-web/node_modules/.bin/playwright install chromium
WUU_REVIEW_PLAYWRIGHT_PATH="$PWD/clients/mobile-web/node_modules/playwright" \
  node desktop/scripts/personal-approval-ui-e2e.cjs
```

Both renderers retain their sandbox. Checks cover light/dark, wide/narrow and
large-text layouts, unavailable services, approval/rejection, revocation,
lost-response recovery, automatic review controls and remembered rules. CI uploads
`personal-desktop-hosted-macos-evidence-<PR head SHA>` with screenshots, reports,
logs, exact checkout/PR identity and fixture hashes, including failure evidence.
It excludes browser profiles and uses no real accounts, model or external effects.
Review the pixels as well as the assertions; this is not mobile, native host
authorization, real provider or physical-device acceptance.

To test production approval buttons against a real UserHost and temporary local
shell effect, first build the fixture above, then run:

```bash
WUU_PERSONAL_BROWSER_E2E=1 go test ./internal/appserver -run '^TestPersonalApprovalBrowserToNativeEffect$' -count=1 -v
```

The test writes screenshots and a receipt report to
`desktop/out/personal-approval-native/`. Navigation and model transport remain
fixtures. `WUU_REVIEW_CHROMIUM` can select an installed Chromium executable.
On macOS use `TMPDIR=/private/tmp` to avoid temporary-directory symlink aliases.
The account chain uses a synthetic HTTP provider and a real bundled runtime:

```bash
WUU_CONNECTOR_CHAIN_E2E=1 go test -ldflags "-X github.com/blueberrycongee/wuu/internal/version.Version=v$(cat VERSION)-dev" ./internal/appserver -run '^TestPersonalConnectorRealBundleOwnerReceiptChain$' -count=1 -v
```

For CLI-only development:

```bash
make build-go
./bin/wuu --help
```

Bundled business plugins use TypeScript source under `plugins/<id>/src/`.
`make build-plugins` emits self-contained JavaScript into the embedded package assets;
`make build-go`, `make install`, and desktop core builds regenerate those assets before
compiling Go. The checked-in bundles keep plain Go builds reproducible without an npm
install. `make check-plugins` rejects stale generated bundles.

The desktop supplies its own Electron Node runtime to all Node-based plugins, so an
installed desktop needs no system Node or separate business-plugin helper binaries.
The CLI uses Node from `PATH` unless `WUU_NODE_EXECUTABLE` explicitly selects a runtime.
Local TypeScript-file development requires Node 22.7 or newer (or the desktop runtime).

After `make build-plugins`, run `./bin/wuu plugin dev plugins/todo` to watch a bundled
plugin's source through the public directory-development workflow. Its generated
`plugin.json` and `dist/` copy are ignored locally; edit the canonical manifest and
presentation assets under `internal/plugin/bundled/<id>/`, then rebuild to refresh
those copies. Runtime source saves rebuild automatically. A verified development
generation takes precedence over its installed package while retaining development
provenance. Standalone TypeScript files still use `wuu plugin dev ./extension.ts`
without a manifest or build. See the [plugin quickstart](../customize/plugin-quickstart.md).

`make install` installs the CLI from the checkout. The release workflow packages only the macOS arm64 desktop preview. Linux x64 AppImage/Debian packages are experimental source builds. Windows CI and packaging scripts do not imply a published Windows release. See [installation](../getting-started/installation.md) for user-facing availability.

### Desktop package size and runtime verification

Desktop production dependencies are the modules loaded by Electron at runtime
(`electron-updater` and `node-pty`). Renderer libraries belong in devDependencies:
Vite bundles their code, lazy chunks, workers, fonts and styles into `out/`.
Keeping them as production dependencies makes electron-builder ship a second raw
copy. Renderer JavaScript is minified with function/class names preserved for Cordis.
Do not remove worker/assets output or native PTY files to reduce size.

Renderer builds emit `out/renderer/THIRD-PARTY-LICENSES.txt`, including transitive
bundled notices. Missing license text fails the build; version-specific upstream
supplements live in `desktop/vendor/licenses`. Packaged JavaScript/CSS source maps
are excluded, so source-level debugging needs the development build. Every
`afterPack` run checks the archive's runtime dependencies, workers and notices.

After packaging on macOS, run `npm --prefix desktop run test:e2e:packaged --
/absolute/path/wuu.app /absolute/path/evidence`. The check copies the app outside
the checkout, uses an isolated profile/workspace, and exercises core/updater,
native terminal, Monaco TypeScript diagnostics, PDF workers/rendering and Mermaid.
The evidence directory contains the tested archive hash, logs, results and screenshots.
Add `--artifact-only` for inventory checks without launching the app.

Compare full ZIP bytes and updater-planned download bytes separately when measuring
updates. Use the same old/new source revisions, architecture, signing policy,
compression options and build inputs for baseline and optimized pairs. Uncompressed
ASAR savings are not download savings; compression can change block reuse even
when most underlying files are unchanged.

### Linux desktop packages

On Linux x64, run `npm --prefix desktop run pack:linux` for an unpacked app,
`dist:linux` for local AppImage/Debian packages, or `release:linux` for packages
with artifact verification. All three are experimental and have no public update feed. Install the
same locked dependencies used by `make setup`; builds need `dpkg-deb` and the
standard Electron Linux libraries. Packaging builds the Go core, Linux CUA helper, bundled
plugins, Web assets, native node-pty module and checksum-pinned Linux ripgrep.
The command does not publish anything. Before public Linux releases, verify real
Secret Service integration, installed Debian packages on stock Ubuntu 24.04,
FUSE-mounted AppImage launch, and an actual AppImage update/relaunch cycle.
Launchers use X11 or XWayland with Chromium sandboxing enabled; never disable
system security controls to make them start. Confined tool execution requires
Landlock ABI 3 or later. MCP OAuth requires session D-Bus and an unlocked
Secret Service keyring. Native Wayland and Linux arm64 remain unsupported.

`npm --prefix desktop run test:e2e:linux-package` opens both extracted packages
in an X11/XWayland session, checks their production renderer and preload, and
saves screenshots/logs under `desktop/release/linux-package-evidence/`. CI uses
`xvfb-run --auto-servernum` and keeps Chromium sandboxing enabled. This is not
package-manager installation, a FUSE mount check, a native Wayland test, or a
complete installed upgrade. Linux packaging CI also requires all five existing
Landlock filesystem boundary cases to pass without skips.

### Native steering end-to-end check

Build the core, then run `WUU_E2E_CORE=bin/wuu node scripts/native-steering-e2e.mjs`
with Node 22.13 or newer. The fixture starts the real stdio app-server, a controlled
native subprocess, and a disposable SQLite store. It checks same-turn steering,
turn-ID fencing, delayed acknowledgement, rejection, cancellation, persistence
faults, restart recovery, and unsupported-protocol fallback. It saves results,
protocol transcripts and the tested binary hash under `.tmp/e2e/native-steering/`;
set `WUU_STEER_E2E_OUTPUT` to choose another output directory. It uses synthetic
data and no external inference, and does not validate desktop rendering or an
installed native engine.

After building the desktop renderer, run
`cd desktop && electron scripts/native-steering-e2e.cjs` to inspect restored
unconfirmed input in the production UI. It checks read-only recovery, complete
clipboard content, ordinary held input controls, and wide/default-font and
narrow/large-font layouts. Results and screenshots are saved to
`desktop/out/e2e/native-steering/`; set `WUU_STEER_UI_OUTPUT` to override it.

## External engine discovery smoke check

On macOS, build the desktop and core, then exercise the real settings refresh
flow through LaunchServices with a system-only PATH and disposable user data:

```bash
go build -o desktop/build/bin/wuu-core ./cmd/wuu
go build -o desktop/build/bin/fakecodex ./internal/codexengine/testdata/fakecodex
(cd desktop && npx electron-vite build)
open -n -W -a "$PWD/desktop/node_modules/electron/dist/Electron.app" \
  --env PATH=/usr/local/bin:/usr/bin:/bin \
  --args "$PWD/desktop/scripts/engine-discovery-e2e.cjs" --use-mock-keychain
```

Read `desktop/out/e2e/engine-discovery/result.json` for the result (`open` does not
forward the app's exit status). The check covers startup detection, installation
while running, the real Settings refresh button, a native Codex protocol turn,
new shell directories, and explicit disable. It uses a synthetic Codex peer and
requires no system-wide Codex installation; it does not test upstream login or
inference. Use `open --env WUU_ENGINE_DISCOVERY_OUTPUT=/absolute/output` to keep
separate evidence folders.

## Choose the relevant checks

| Command | What it checks or builds |
| --- | --- |
| `make check-go` | Module consistency, formatting, vet, Windows/macOS cross-builds |
| `make test-go` | Go tests for the CLI, core, runtime boundaries, and prompts |
| `make check-plugins build-plugins` | TypeScript plugin types, generated bundle freshness, and runtime packages |
| `make test-plugins` | Plugin source contracts, plus shipped plugin JSONL lifecycle, tools, persistence, and background behavior with disposable host fixtures |
| `make check-desktop test-desktop` | Desktop TypeScript and launcher/unit tests |
| `make build-desktop` | Shared Web assets and Electron main/preload/renderer bundles; not a packaged app |
| `make check-clients test-clients build-clients` | Protocol/SDK/client types, SDK/client tests, and retained Web/Expo bundles |
| `make test-native` | Desktop macOS Computer Use helper tests, not phone app tests |
| `make build-linux` | Linux x64 core, desktop build and directory package |
| `make build-macos` | Core/helpers, desktop build, and directory-packaged macOS app |
| `make docs-policy-check check-docs build-docs` | Documentation policy, site diagnostics, and generated site/link checks |

`make check`, `make test`, and `make build` aggregate the corresponding repository targets. `make ci` runs all three; it does not include native phone verification, macOS packaging, or the docs-site build. `make release-check` adds version validation, uncached Go tests, desktop tests, and the macOS native helper gate. Use the [release guide](release.md) for publication requirements.

Type checks, unit tests, and successful bundles are different evidence from a working app. For UI changes, inspect the affected rendering and interactions using the [desktop UI guide](desktop-ui.md). For plugin changes, also exercise actual tool calls or rendered contributions; package validation alone does not do that.

For SDK tool scheduling, build the TypeScript SDK with
`npm --prefix packages/plugin-sdk run build`, then run
`node scripts/plugin-tool-scheduling-e2e.mjs`. It exercises the official
TypeScript SDK and bundled subagent and peer tools over real JSONL subprocess
pipes with synthetic host services. It requires no Go build or model credentials.
Results and wire traces are retained in `.tmp/plugin-tool-scheduling/results.json`;
`WUU_E2E_OUTPUT` selects another artifact directory. This verifies the SDK process
boundary, not the full Go host, inference provider, or desktop UI.

`npm --prefix desktop run test:renderer-recovery` intentionally crashes hidden
Chromium renderers to check recovery, retry limits, window isolation, and IPC.
It uses a temporary profile and synthetic content, not your Wuu data. Run it in
a graphical desktop session; it does not validate native dialog appearance or
packaged-app behavior.

`npm --prefix desktop run test:e2e:stream-settlement` checks that finishing a
reply preserves its rendered paragraph, heading, list, quote and code geometry.
It covers early and late final-answer classification in both themes, wide/narrow
windows and 14/15/20px text. It starts its own fixture server and temporary
Electron profile; no running desktop or model service is needed. Linux CI runs
it with `xvfb-run --auto-servernum` and `-- --no-sandbox`. Measurements and
screenshots go to `desktop/out/stream-settlement/` (`WUU_SETTLEMENT_OUTPUT`
overrides this). Desktop CI runs the same gate and uploads its evidence.

`npm --prefix desktop run test:e2e:stream-code-cursor` checks where the
streaming cursor paints when a fenced code block ends a live reply: open and
closed fences, with and without a language, empty and nested in a list. The bar
must follow the last code character inside the code card, stay outside the
copied `<code>` text, and keep the card height when the reply settles. It uses
the same self-started fixture server across both themes, 1000/420px windows and
15/20px text. Measurements and screenshots go to `desktop/out/stream-code-cursor/`
(`WUU_CODE_CURSOR_OUTPUT` overrides this).

### First-message continuity acceptance

After building the desktop and core, run `npm --prefix desktop run test:e2e:first-send`.
`WUU_DESKTOP_CORE` selects the tested core. The fixture uses a fresh temporary
profile and a loopback scripted provider, with real Electron input, preload,
main process and Go admission. It gates thread creation, turn admission and
notifications separately; `WUU_FIRST_SEND_ORDER=event-first|ack-first|rejected`
selects the delivery order or an explicit rejection. Repeated Enter must admit
one message, and its bubble must remain visible in every sampled frame without
restarting its entrance. Later draft edits must survive admission and failures.
Set `WUU_FIRST_SEND_ATTACHMENT=1` for an attached file, and
`WUU_FIRST_SEND_THEME`, `WUU_FIRST_SEND_FONT`, and `WUU_FIRST_SEND_WIDTH` for the
visual matrix. Chinese input uses native text insertion, not OS IME candidates.

Desktop session CI runs all three orders plus rapid identity adoption during the
entrance, including dark/narrow/large-text attachment coverage, and uploads `report.json`, per-frame `frames.json`, logs,
screenshots and core/renderer hashes. `WUU_FIRST_SEND_OUTPUT` chooses the evidence
directory; `WUU_FIRST_SEND_DESKTOP` can select an already-built baseline for a
repeatable RED comparison. Linux headless rendering is not physical macOS
acceptance; use the documented disposable Electron test rig.

### Error message appearance and recovery acceptance

After building the desktop and core, run:

```sh
WUU_ERROR_STYLE_FONT=15 npm --prefix desktop run test:e2e:error-message-style
WUU_ERROR_STYLE_FONT=20 npm --prefix desktop run test:e2e:error-message-style
```

`WUU_DESKTOP_CORE` selects the built core. Each run uses isolated application
and user profiles with a loopback synthetic provider, exercising real Electron
input, preload, main and Go. It checks light/dark themes, 1280/640px windows,
IM/regular bubbles, readable text, clipping, native disclosure and keyboard
focus, manual continuation after HTTP 401, and automatic recovery after HTTP 503.
The details must preserve the core's diagnostic. For structured native-provider
errors, the core extracts the error message, redacts credential-shaped fragments,
and limits the detail to 200 Unicode characters. Other response fields and
unstructured proxy pages are not forwarded. Unparseable errors retain their
failure category.

Session CI runs both font sizes against its existing renderer/core builds and
uploads synthetic screenshots, geometry, logs and build hashes. Evidence defaults
to `desktop/out/e2e/error-message-style-15/` or `error-message-style-20/`;
`WUU_ERROR_STYLE_OUTPUT` overrides it, and `WUU_ERROR_STYLE_DESKTOP` selects an
already-built comparison desktop. Review the rendered frames for bubble-family
consistency; automated checks do not pin CSS declarations or replace visual
acceptance. Linux results are not physical macOS acceptance.

### Confirmed archive acceptance

After building the desktop and core, run each disposable scenario:

```sh
for mode in running stale-completed workspace-switched provider-replaced; do
  WUU_ARCHIVE_MODE="$mode" npm --prefix desktop run test:e2e:confirmed-archive
done
```

`WUU_DESKTOP_CORE` selects the core. The fixture uses native sidebar and notice
clicks, a loopback streaming provider and a public local plugin; no real accounts
or conversations are used. It checks one explicitly confirmed force request
under repeated clicks, stale running presentation, workspace switching, provider
replacement, durable user/assistant history and the archive catalog. The running
case also queues input and opens the selected storage in an independent process
to prove that the exact input remains held without starting another model turn.
It builds `scripts/session-fixture` unless `WUU_SESSION_FIXTURE` selects an existing
helper. Durable previews are inspected without resuming or activating a session.

Session CI runs all four scenarios, including dark/narrow/20px confirmation.
`WUU_ARCHIVE_THEME`, `WUU_ARCHIVE_FONT`, and `WUU_ARCHIVE_WIDTH` select visual
variants. Reports include native-input observations, request dispositions, durable
history, synthetic screenshots and build hashes under
`desktop/out/e2e/confirmed-archive/<mode>/`; `WUU_ARCHIVE_OUTPUT` overrides that
path and `WUU_ARCHIVE_DESKTOP` selects an already-built comparison desktop.
Review the screenshots as well as assertions. Linux Electron is not physical
macOS acceptance.

### Composer footer acceptance

After building the desktop and core, run the font-size and name-length matrix:

```sh
for font in 15 20; do
  for long_names in 0 1; do
    WUU_FOOTER_FONT="$font" WUU_FOOTER_LONG_NAMES="$long_names" \
      npm --prefix desktop run test:e2e:composer-footer
  done
done
```

Each disposable Git project exercises light/dark themes, wide and narrow panes,
and expanded/collapsed tool rails through production main/preload/core. Native
panel dragging reproduces a 240–320px composer. Checks cover footer geometry,
unchanged control font sizes, clipping, trusted clicks, focus and editable draft
input. Message submission and inference are forbidden by the fixture.

Session CI runs all four combinations using its existing renderer/core builds.
`WUU_DESKTOP_CORE` selects the core; `WUU_FOOTER_DESKTOP` selects an already-built
desktop. Reports, geometry, screenshots and build hashes default to
`desktop/out/e2e/composer-footer-<font>/` (with `-long` for long names);
`WUU_FOOTER_OUTPUT` overrides the evidence directory. Review the synthetic
screenshots as well as assertions. Linux Electron is not physical macOS acceptance.

### Next-message suggestion acceptance

`make test-plugins` includes the shipped next-message JSONL runtime and desktop
provider lifecycle contracts. For the real plugin → Go model service → HTTP
transport chain, build the core with `make build-go` and run
`node scripts/next-message-model-e2e.mjs`. This starts only a loopback synthetic
provider, checks token/input limits, cancellation and accounting, and writes
receipts under `.tmp/e2e/next-message-model/` (`WUU_NEXT_MESSAGE_E2E_OUTPUT` overrides it).

After `npm --prefix desktop run build`, run
`cd desktop && electron scripts/next-message-e2e.cjs`. The fixture mounts the
production App and plugin with synthetic turns and mocked model replies. It
checks keyboard behavior, workspace routing, settings and light/dark,
wide/narrow, default/large text, retaining screenshots and a captured-frame
recording. Linux needs a graphical display such as Xvfb; use `--no-sandbox` only
in a disposable test environment that requires it. Set `WUU_NEXT_MESSAGE_E2E_OUTPUT`
to choose the evidence directory. These checks do not evaluate live-model
suggestion quality or provider billing.

### Live activity preview acceptance

The macOS preview canvas is a local main-process build asset; its decoder ships in the sandbox preload. It does not depend on `ELECTRON_RENDERER_URL`. A resolved tool target brings its existing card to the front when revisited. Capture failures retry with capped backoff while the activity remains live, and show a connecting state without requiring a manual retry. Unavailable frames are hidden until fresh pixels arrive.

Run `node desktop/scripts/activity-preview-e2e.cjs` after installing desktop dependencies. It bundles the production Electron preview shell and browser/native content adapters, opens isolated browser pages, and starts a synthetic native-frame host subprocess using JSONL commands and binary AVC session output. It verifies independent targets in one session, the five-card visible limit and overflow replacement, promotion, session visibility, dialog suppression, individual dismissal and reopening, native authority updates across retained targets, stale callbacks, frame acknowledgement, capture-error recovery, and teardown. Results, transport logs, appearance frame samples, stack geometry and screenshots are saved under `desktop/out/activity-preview/`; `WUU_ACTIVITY_PREVIEW_OUTPUT` selects another directory. macOS also records composed stack screenshots in light/default-text and dark/large-text layouts. Headless Linux uses software rendering and a synthetic display automatically.

Build the core, then run `WUU_BROWSER_OWNERSHIP_CORE=bin/wuu node desktop/scripts/browser-task-ownership-e2e.cjs` to check real Go execution ownership and Chromium input. Stop must interrupt the current run; a later user instruction must work with new authority while old execution IDs remain rejected. The fixture also covers browser task isolation, retained pages, takeover during pending input, and cleanup. Evidence is written under `desktop/out/browser-task-ownership/`.

These checks do not verify ScreenCaptureKit, native application input, macOS permissions, or packaged signatures. On a Computer Use-enabled macOS build, also check browser → native app → browser switching, two windows of one app, Terminal and Wuu as ordinary targets, hidden/minimized windows, target closure, Screen Recording denial/revocation, and takeover during pending input. Hide and Stop must leave the observed applications running; extension disable or replacement must retire its stream. Check both themes, default and large text, reduced motion, and drag/resize near the composer. `node desktop/scripts/inspect-cua-pip.cjs` records process/window diagnostics and captures for a running native preview; a running helper alone is not proof of live pixels.

### Linux Computer Use acceptance

Build the core with `go build -ldflags "-X github.com/blueberrycongee/wuu/internal/version.Version=v$(cat VERSION)" -o desktop/build/bin/wuu-core ./cmd/wuu`, the helper
with `npm --prefix desktop run build:cua-linux`, and the desktop with
`cd desktop && npx electron-vite build`, then run
`node desktop/scripts/linux-cua-e2e.cjs` from the repository root in an isolated
X11 session with XComposite, XTEST, a window manager, compositor, and FFmpeg.
The Linux acceptance workflow provides Xvfb, Openbox and xcompmgr. It exercises
production helper input, exact-window capture and the production PiP factory;
activity is supplied directly to the observation coordinator.

The same run samples an animated preview for 30 seconds, a 2560×1600 target for
15 seconds, hidden-preview idle for 8 seconds, and resumed capture for 10 seconds.
Native actions include the host's canonical-target discovery calls. It records
main-loop delay, renderer responsiveness, video cadence, input response latency,
per-process CPU and RSS samples, memory trends, and repeated track teardown and
recovery in `desktop/out/e2e/linux-cua/performance.json`. `results.json`, screenshots
and a GIF retain functional and visual evidence. `WUU_LINUX_CUA_OUTPUT` selects
the evidence directory.

The checked budgets detect stalls and resource-growth regressions; CPU samples
are reported rather than treated as a portable benchmark. CI records its virtual
display, CPU, Electron version and software rendering.

A second process imports the production desktop main, preload and renderer with
an isolated profile and a scripted loopback provider. The real composer starts a
Go app-server turn through the bundled Linux CUA plugin. The provider boundary
must receive target IDs, screenshot images and fresh snapshot metadata, including
`after=vision`; its returned pixels must also show the fixture's synchronous
post-click paint, not the previous state. An animated target separately verifies
the bounded settling timeout. Actual Go activity notifications create the PiP;
closing it must release capture while two native clicks continue and the turn
completes and persists. `full-app.json` records these checks and a 10-second
application responsiveness sample; `full-app-live.png` and `full-app-desktop.png`
show the actual application. No credentials or live inference are used. This
source-built acceptance does not verify an installed package, physical Linux
hardware, live-model behavior, or performance parity with a Mac.

### Native history protocol E2E

Build the CLI with `make build-go`, then build the local protocol fixture with
`go build -o bin/fakecodex ./internal/codexengine/testdata/fakecodex` and run
`node scripts/native-history-e2e.mjs`. The driver starts real Wuu and fake Codex
processes with disposable stores; it uses no vendor credentials or inference.
It covers native forks, edit cutoffs, transaction failures, unsupported replies,
legacy identities, child/parent isolation, and restart recovery. Results and raw
protocol logs are written under `.tmp/e2e/native-history/`; set
`WUU_HISTORY_E2E_OUTPUT` to select another artifact directory. This checks the
app-server protocol, not desktop rendering or a live vendor CLI.

### MCP connection lifecycle

After building the core, run the loopback lifecycle fixture:

```sh
go build -o bin/wuu ./cmd/wuu
node scripts/mcp-connection-generations-e2e.mjs
```

It starts real app-server processes with disposable state and synthetic MCP
servers. Deterministic response barriers cover Disconnect, Connect, Refresh and
shutdown during background initialization and tool discovery, including later
explicit reconnects and unaffected servers. It also fills the four-connection
startup limit, then verifies that newer Disconnect, Connect and Refresh actions
supersede startup work still waiting in the queue. It does not use real credentials
or validate the desktop UI. `WUU_E2E_CORE` selects another core binary;
`WUU_MCP_E2E_OUTPUT` selects the evidence directory. The default is
`.tmp/e2e/mcp-connection-generations/`, containing JSON RPC transcripts, server
requests, binary hashes and pass/fail receipts. Existing manager tests additionally
cover concurrent operations that the serial app-server RPC dispatcher cannot
issue together, plus permanent revocation and retired-client callbacks.

### MCP authentication across reloads

The required Public provider conformance CI job runs this gate on a version-stamped
fixture executable and checks its source, binary hash and passing boundary report.
Only reports and diagnostic logs are uploaded, never fixture credential stores.

Run `go run ./scripts/mcp-auth-reload-e2e` to exercise the shared runtime and
app-server protocol against a loopback OAuth/MCP service. It saves synthetic
credentials in a disposable file store, then covers authenticated startup,
manager replacement, a login started before replacement, a retained foreground
tool call, disable/re-enable, and adding the first MCP server after empty startup.
It checks that managers and transport sessions remain generation-owned and that
RPC responses do not expose credentials. No model or external engine is invoked.

Pending authentication retains its original manager and selected credential
services, rather than transferring OAuth state to a replacement. Compatible
reloads may continue; disable, resource/source changes and credential-authority
changes revoke the attempt. Prepared restart-only provider configuration is
compared internally; secret or mutable provider settings conservatively prevent
cross-generation reuse. Cancellation, connection close and expiry release the
retained generation after physical cleanup.

Equivalent selected credential authorities share bounded, process-local refresh
gates; token publication still uses credential compare-and-swap. This is not
distributed or multi-host refresh coordination. The existing publication writer
remains serialized, so another publication can wait for retirement; credential
I/O does not hold the generation lookup or manager-wide locks.

The fixture explicitly selects the headless composition and its file credential
provider, without discovering business plugins. It does not test macOS Keychain
or the desktop UI. Receipts, connection identities and RPC output
are saved under `.tmp/e2e/mcp-auth-reload/`; set `WUU_MCP_AUTH_E2E_OUTPUT` to use
another evidence directory.

### Provider latency evaluation

The built-in provider path minimizes setup and upload work independently: one
streaming HTTP client per provider owns its pool; Codex, Grok Build and SuperGrok
credential adapters share that pool while rebuilding authentication per request. Custom HTTP transports
retain their proxy and deadline behavior. Codex `auto` can reuse a prewarmed
WebSocket and send a history delta on compatible continuations. Gzip remains an
explicit endpoint experiment for HTTP bodies; API compatibility alone cannot
establish support. These mechanisms preserve payload meaning, cancellation and
submission accounting. The [model-service guide](../getting-started/model-services.md#streaming-latency)
describes their operating boundaries.

Run the reusable real-provider evaluation with a configured provider identifier:

```sh
mkdir -p .tmp/provider-latency
go run ./scripts/provider-latency-e2e -provider openai-codex -transport sse \
  -records 320 -repeats 2 -turns 2 -label candidate \
  > .tmp/provider-latency/candidate.jsonl
python3 scripts/provider-latency-e2e/score.py .tmp/provider-latency/*.jsonl
```

This uses normal local credential resolution and sends only generated repository
records. It can incur charges. It does not edit saved configuration. `-records 0`
measures short histories; `-tool` executes a synthetic tool and checks its result.
It forces the first tool call by default; add `-force-tool=false` to test normal
auto choice on endpoints that reject forced calls. Keep those policies separate.
Compare `-transport websocket` (full context) with `-transport auto` (eligible
deltas), and add `-prewarm` to measure send latency after setup. Prewarm duration
is reported separately. `-gzip-endpoint` accepts one exact request URL for that
process only; omission clears any inherited gzip opt-in for the evaluation.
Failures stop dependent turns in that conversation but preserve other repeats.

JSONL includes the fixture hash, model, workload, deadline, correctness, first
text, first usable text/tool call, completion, DNS/TLS and HTTP timing, body sizes
when HTTP exposes Content-Length, connection reuse, WebSocket replay state,
submission counts and reported token usage. It excludes credentials, raw errors,
prompts and model reasoning. Missing timing fields are unknown, not zero-cost
work. This covers the real agent loop, tool execution and provider; desktop IPC
and painting are outside the measurement. Request-written time includes local
preparation, connection and upload; first HTTP byte also includes server work.
The probe does not claim to isolate server queueing from model prefill.

Build baseline and candidate with the same runner, dependencies and machine.
Keep the source revision, patch, runner and executable hashes with the reports.
For linked worktrees, prefer `go build -buildvcs=false` with
`-ldflags='-X main.sourceRevision=<commit> -X main.sourceDiff=<patch-sha256>'`:
verify the declared source against the checkout, and use `none` only for an
unmodified provider baseline. Interleave A/B/B/A runs with equal prompts, effort,
deadlines and tool policy. Separate first and subsequent turns, provider/model,
short/long histories and tool loops. Do not combine WAN measurements with body
pacing, injected network delay or profiled runs. Report prompt-cache usage because
backend caches and load can dominate the result.

The scorer reports correctness as `100 × passed / planned`. A pass requires the
expected answer, tool result where applicable, no truncation and the expected
submission count. An extra recovered submission fails this strict contract even
if the eventual answer is correct. Missing dependent turns remain in the planned
denominator. The latency index is `100 × baseline / candidate` using mean
first-text time, charging a full deadline for failed or unrun turns. The baseline
is uncompressed SSE with label `baseline`, matched by workload and turn; it must
pass its correctness gate before an index is emitted. Higher than 100 means
faster for that sample. Also inspect successful P50/P90, completion and failures;
a small sample does not establish tail latency or a general product score.

Use `-loop-workload short|long|tools|many-tools` for the default driver with an
exact short answer, 128 output lines, or 8/64 dependent synthetic tool calls.
Each tool result reveals the token required by the next call. For example:

```sh
go run ./scripts/provider-latency-e2e -provider openai-codex \
  -model gpt-6.1-terra -reuse-codex-credentials -transport auto \
  -loop-workload many-tools -records 320 -repeats 4 -timeout 600s \
  -label candidate > .tmp/provider-latency/loop-candidate.jsonl
```

`-model` overrides the model in this process. `-reuse-codex-credentials` explicitly
selects the native, read-only Codex CLI credential source for loop workloads.
These workloads use low reasoning effort, disable automatic compaction, and
exclude durable runtime storage. They report request-ready/model-done timestamps,
provider replay state, allocations, tool-definition reads and retry counts. A
recovered extra submission fails the strict `passed` check even if the task
finishes correctly; retain that sample and its elapsed time. The transport scorer
does not score `loop_sample` records. Compare complete tasks by workload,
history size and transport, and record concurrency when running variants together.

Use `-list-providers` to list configured names and models without credentials.
For command scheduling, add `-shell-workload -repeats 3 -timeout 120s` with either
configured DeepSeek or Codex. Add `-shell-delay 0s` for the short-command control.
This separate workload ignores the synthetic
history/tool/prewarm flags. A real model runs an allowlisted PTC program with a
25-second shell fixture and an independent read, then reads the final result
in a second turn. The runner verifies one launch, both answers, tool counts,
completion ownership and output before/after a background handoff. It reports
`ready_ms` for the first answer separately from `total_ms` for final verification,
plus per-tool execution and `queue_wait_ms` (unknown on older baselines).
Completion reaches the runner through the real process manager; the runner then
starts the second model turn. Desktop notification delivery is outside this probe.
The transport scorer does not score this workload. Compare its JSONL records by
provider and revision; an earlier first answer does not mean the build finished
sooner. Use the same runner on both revisions and retain failures in the report.

Local raw reports belong in ignored output directories. Public performance claims
require a complete clean-source record under [evals](../../../evals/README.md).
CI should gate deterministic connection reuse, payload/redirect contracts,
prewarm/delta behavior, cancellation and recovery, rather than live wall-clock
thresholds or credentials.

### Workspace PDF preview

Run `npm --prefix desktop run test:e2e:workspace-preview` in a graphical session
to exercise the real renderer and PDF.js with generated PDFs. It checks retries,
named and explicit destinations, keyboard/middle-click navigation, page bounds,
source replacement, retained hidden panels, and close/retry races. External-link IPC is recorded rather
than opening the system browser; selected real destination responses are delayed
to check stale results. JSON, synthetic PDFs, and screenshots are written under
`desktop/out/e2e/workspace-preview/`. No installed profile or Go core is used.

Without a graphical session, run
`node desktop/scripts/workspace-preview-e2e.cjs --pdf-fixtures-only` to verify the
same PDF bytes with real Node PDF.js. This checks parsing, named/page-reference
resolution, and unsafe action data, but does not verify rendering or clicks.

### Native browser layout and motion

Workbench websites use retained Electron `WebContentsView` instances. Selecting
another destination hides the page; it does not navigate or recreate it. Explicit
closure, resource reclamation, and renderer recovery have separate lifecycle rules.
Agent Browser attaches to the same page under its existing turn ownership.

Main owns native view bounds in device-independent pixels. Window-filling pages
report chrome insets so native window resizing can update them without waiting
for a renderer frame. Embedded extension surfaces report their DOM rectangle.
That fallback follows CSS transitions and animations on the surface and its
ancestors, including cancellation, reversal, and overlapping effects. It also
tracks moving occluders, deduplicates geometry reports, and stops sampling when
motion settles. Scroll-driven effects follow scroll events rather than keeping a
continuous timer while stationary. A native sibling does not inherit a React element's transform or
clip; renderer-to-main bounds messages are not an atomic presentation transaction.

Do not independently animate a native page while its React chrome follows another
timeline. Any native animation change must verify composed pixels, intermediate
viewport size, native hit testing, focus/IME, interruption, and retained page
identity. A smooth compositor transform alone does not establish these contracts.

After building core and desktop, run
`desktop/node_modules/.bin/electron desktop/scripts/browser-workspace-switch-e2e.cjs`
in a graphical session. It exercises the production main, preload, renderer, and
real webpages, checking retained state, native bounds during CSS motion, overlay
occlusion, cancellation, and sampling at rest. Artifacts are written under
`desktop/out/e2e/browser-workspace-switch/`; `WUU_BROWSER_SWITCH_OUTPUT` selects a
different directory. These geometry checks permit asynchronous sampling skew and
do not measure presentation FPS or prove that every frame is aligned.

### Live resize layout guard

After a desktop production build, run `npm --prefix desktop run test:e2e:resize-live-layout`
in a graphical session. CI can use `xvfb-run --auto-servernum` with the Electron
script directly; it does not rebuild the renderer. The fixture reuses the long
Markdown history from `resize-e2e-preload.cjs`, with synthetic notifications and
browser-host bounds. It does not exercise a real Go process or embedded browser.

The JSON artifact at `desktop/out/e2e/resize-live-layout.json` records public
theme/syntax tokens, host geometry, intermediate message widths and text line
counts during left/right drags and collapse/expand animations. It also checks
reversing an exiting workspace sheet, ending a drag on window deactivation,
stream-following, paused-reader endpoint anchoring, and submitted-query placement
and holding during reflow. Continuous samples establish live rewrapping; endpoint
checks alone do not prove every painted frame keeps an identical scroll offset.
There is no CI wall-clock performance threshold.

For a same-environment source-built A/B comparison, run the driver against the
baseline first, then the candidate. Set `WUU_E2E_RENDERER` to each built
`out/renderer/index.html` and `WUU_RESIZE_OUTPUT` to separate JSON files. On the
candidate run, set `WUU_RESIZE_COMPARE` to the baseline JSON to compare all public
tokens and settled host geometry. No CSS is injected by this driver. Do not pool
these instrumented layout checks with low-probe timing runs. Linux headless
Electron needs `--ozone-platform=headless --ozone-override-screen-size=1440,1000`;
otherwise the default display may be too small for a meaningful viewport.

For a low-probe panel diagnostic, set `WUU_RESIZE_DIAGNOSTIC=panels` with the
same command and artifact selectors. It reuses the real resize handlers for 81
identical input steps per empty-composer left/right round trip. JSON includes
CDP style/layout counters, action duration, rAF intervals, and observed inline
width changes. It does not read per-frame geometry, inject CSS, profile CPU,
record video, or enforce a latency threshold. Run baseline and candidate
sequentially under the same display conditions, using separate output files;
this mode is independent of the full correctness gate.

### Session switch performance guard

After installing dependencies, build the core and desktop, then run the real
Electron/main/preload/Go fixture in a graphical session:

```sh
mkdir -p .tmp/performance
go build -o "$PWD/.tmp/performance/wuu-core" ./cmd/wuu
(cd desktop && ./node_modules/.bin/electron-vite build)
WUU_DESKTOP_CORE="$PWD/.tmp/performance/wuu-core" WUU_SWITCH_CHECK_BUDGET=1 desktop/node_modules/.bin/electron desktop/scripts/session-switch-e2e.cjs
```

The fixture opens disposable synthetic conversations without inference. It
records native-click-to-content and draft/send-readiness frame timings, then
counts work through background resume completion and two more animation frames.
Frame opportunities do not prove physical presentation; readiness includes the
input probe's IPC overhead. Initial visits, repeats, pool churn, and archive
blocking remain separate. Wall-clock P50/P75 are diagnostic, never CI gates.

CI checks repeated large-fixture switches against the resume-call, layout, and
style-recalculation ceilings in
[`session-switch-budget.json`](../../../desktop/scripts/session-switch-budget.json).
These counters include the observer and input probe. Resume calls and layouts
must meet their ceilings on every switch. Style recalculations use the median
of three switches to each large session: page-wide animations can add work that
varies with timing. Individual samples and their maximum remain in the evidence.
The ratchet rejects higher ceilings, removed counters, or a changed workload. It
uploads raw results, a report, logs, and a final synthetic screenshot as
`session-switch-evidence`.

For diagnostics, omit `WUU_SWITCH_CHECK_BUDGET` and set `WUU_SWITCH_TURNS=3000`,
`WUU_SWITCH_ROUNDS`, or `WUU_SWITCH_INIT_DELAY_MS=600`. `WUU_SWITCH_TRACE=1`
records a Chromium trace with action/content/interactive marks; do not pool
traced runs with timing baselines. `WUU_SWITCH_OUTPUT` selects the evidence
directory, excluding the temporary profile and database. `WUU_SWITCH_MAIN`
selects another built main bundle and its adjacent preload/renderer for A/B
checks. Results record the loaded artifact hashes; the checkout commit alone
does not identify an externally selected build.

For subscription-history navigation diagnostics, set
`WUU_SWITCH_SUBSCRIPTION_TURNS=30000` and omit `WUU_SWITCH_CHECK_BUDGET`.
This adds about 2 GiB of disposable history and two subscription services with
isolated credentials and disabled external engines. It checks cross-project new
drafts while an opt-in statistics response is held at IPC, then after an injected
IPC failure, and verifies the real backend's request attribution and token totals.
`results.json` includes the separate startup-to-conversation frame measurement,
`subscriptionResults`, database size, observed process
spawns, navigation RPC timings, and statistics response timings before the gate.
These are RPC envelopes, not isolated SQL timings. A first project visit is not
necessarily a cold process start; keep those measurements separate. The fixture
also saves `subscription-navigation.png`. The held response tests navigation
independence, not a database lock or an account-service outage.

### Core RPC phase timing

Start a diagnostic core with `WUU_RPC_TIMING=1` to add `rpc_timing` JSON records
to `WUU_HOME/log/debug.log`. Normal core startup initializes this metadata log;
verbose logging and `WUU_DEBUG_WIRE` are not needed. Do not enable wire logging
for latency tests: it can contain request and response text. The default timing
path has no recorder, hashing, clock samples or diagnostic allocations. After
changing the Go instrumentation, rebuild the core; rebuilding the renderer is
not needed when the test already selects that core with `WUU_DESKTOP_CORE`.

Records contain a core PID, a whitelisted method (`other` for unknown methods),
hashed request/thread IDs, phase, monotonic milliseconds and a write outcome.
They omit prompts, history, attachments, paths, credentials and error messages.
Correlate the stdin wrapper's request ID with
`SHA256(JSON.stringify(id)).slice(0, 16)` in hexadecimal. Thread hashes use the
UTF-8 ID bytes instead. Group by PID and request hash; sort by `at_ms`, which is
relative to that core's timing recorder, not the renderer or main-process clock.
Critical-section measurements are captured in memory and written after unlock,
so log-line order need not equal event order. Response records use a bounded
metadata buffer, drained when a handler or owned background task returns, or at
server close. `response_records_dropped` makes overflow explicit; such a capture
is incomplete. Timing-enabled samples have probe
overhead and must remain separate from uninstrumented wall-clock baselines.

- `stdin_read`, `handler_start`, `response_written`, `handler_end` distinguish
  request processing from work after the reply. `stdin_read` means the serial
  scanner consumed a complete frame, not when bytes first reached the pipe.
  Existing asynchronous handlers can return before their eventual response.
  `resume_dispatch_wait` and `resume_dispatch_begin/end` identify an off-ingress
  resume or its same-conversation successor; its `handler_end` is ingress return,
  not background completion. Active Stop may bypass pure resume reads, but not
  earlier submitted input. Pending-summary and response-snapshot mutex waits
  are recorded separately from provider reads.
- `resume_*` separates persisted-history loading, child/worktree inspection,
  metadata/held-input reads, process recovery, cache detach and detached cleanup.
- `queue_*` separates input preparation, permission/control checks, actual mutex
  acquisition waits and durable acceptance. `queue_persist` includes the selected
  storage service; it is not a separately measured SQL or filesystem duration.
- `admission_*`, `answer_ready_handoff` and `turn_launch_committed` separate
  previous-turn settlement, plugin refresh, execution lease, history refresh,
  runtime preparation, hooks and the durable user append. Launch is **not** a
  provider request: keep the local provider/HTTP wrapper's dispatch timestamps.
- `session_control_mutex_wait` measures the per-session control-lock acquisition;
  `session_control_input_read` and `session_control_read` measure the selected
  provider reads outside and inside that lock. Unrelated session control
  transactions do not share the provider-waiting critical section.
- `interrupt_*` separates session control, held-input persistence, cancellation,
  worker freeze, managed-process stop and lifecycle bookkeeping. The interrupt
  response and the later terminal notification/UI update are distinct events.

If a queue RPC's wrapper round trip is long but its handler is short, inspect
the preceding handler's response-to-end interval before blaming a lock. A long
aggregate stage is not proof of lock contention; only `*_mutex_wait` directly
measures acquisition. Retain the exact core/UI hashes, fixture sizes and both
instrumented and uninstrumented results.

### End-to-end journey diagnostics

The same fixture always records startup through a restored conversation and a
native typed draft with Send enabled for two animation frames. Startup begins at
main-bundle import, after synthetic data seeding, so it excludes the Electron
executable launch. Use fresh fixture profiles and alternate independently built
baseline and candidate bundles. Filesystem caches are not flushed.

Set `WUU_SWITCH_PACED_STREAM=1` to send a real composer message through the
production preload, main process and Go core to a local synthetic SSE provider.
It streams formatted paragraphs, code and tables in 256-byte chunks with 16 ms
absolute-deadline pacing. The fixture verifies persisted text, native input,
first and final rendered response markers, and an unsent draft typed during
streaming. `paced-stream-results.json` includes raw frame gaps, provider write
times, renderer event times, long tasks, DOM mutations, CDP work/heap metrics and
Electron process CPU/memory snapshots. These are separate clock domains: compare
intervals within each domain, not raw renderer and host timestamps. Process
snapshots cover Electron, not Go-core CPU or total process-tree memory. Heap
snapshots are ungc'd observations, not allocation counts or leak proof.

For focused attribution, add `WUU_SWITCH_STREAM_ONLY=1`. It retains startup,
opens long conversations 1 then 5 natively, and checks the snapshot protocol
before streaming; the recorded cached panes should match the full journey's
0/1/5 population. Other switch/churn scenarios are omitted and are not claimed
as coverage. Keep this workload separate from full-journey results.
`WUU_SWITCH_BUILD_COMMIT` identifies the selected UI build, and
`WUU_SWITCH_CORE_BUILD_COMMIT` identifies a separately selected core for hybrid
UI/core comparisons. Both executable/bundle hashes remain recorded. Retained
builds outside a Git checkout need the explicit UI commit; their source-change
state is null, so retain their verified build manifest alongside the results.
An isolated runner that exports source without `.git` also supplies
`WUU_SWITCH_SOURCE_COMMIT` and `WUU_SWITCH_SOURCE_CHANGES` for the harness source.
Retain the exported source and its hash manifest alongside the results; omitted
source-change information is recorded as null, not as a clean checkout.

Typing stays at the fixed one-third provider-write point. Results record its
zero-based chunk index, emitted/received character progress, rendered text size,
renderer input/frame offsets, host dispatch-to-frame envelope, and overlapping
long tasks. These distinguish event handling from host/IPC scheduling and stream
phase without changing the trigger to favor a result. `WUU_SWITCH_CPU_PROFILE=1`
and `WUU_SWITCH_TRACE=1` now include paced streaming. Such outputs are labeled
`profileOnly`; analyze them separately, never as ordinary timing samples.

For a populated sidebar, add `WUU_SWITCH_SIDEBAR_THREADS=1500` (30 additional projects) or
`5000` (50 additional projects). These are metadata-only synthetic histories with pinned,
archived, scratch and legacy cwd-associated sessions; they do not simulate live
running processes. This opt-in workload is separate from the existing work-count
budget and cannot run with `WUU_SWITCH_CHECK_BUDGET=1`.

For each baseline/candidate run, use the same final harness, fixture counts,
window size, dependency versions and machine, with matching full desktop and Go
builds selected by `WUU_SWITCH_MAIN` and `WUU_DESKTOP_CORE`. Record at least
three alternating pairs and retain every raw result, log and artifact hash.
Keep warmup samples separate from measured results.
Do not pool initial opens with repeats or traced runs with untraced runs.
Headless Linux can use `--no-sandbox --ozone-platform=headless`; its frame cadence
is a property of that rig. Two frames are paint opportunities, not physical
presentation or a claim of 120 Hz. Wall-clock timings remain informational.

### Message-only navigation presentation

Set `WUU_SWITCH_PRESENTATION=1`, `WUU_SWITCH_STABLE_PRESENTATION=1`, `WUU_SWITCH_TURNS=12` and
`WUU_SWITCH_ROUNDS=1` on the session-switch fixture for a separate product
regression journey. It drives the shipped sidebar and composer with native
input through ordinary sessions, split panes, new drafts and browser-to-workspace
navigation via the visible Conversations ribbon, under normal and reduced motion.
Workspace-picker navigation also preserves a multiline unsent draft and its taller
composer; returning to the source workspace preserves its original draft too.
The 1380×860 window is not reduced
to make capture pass; CI repeats at 1× and 2× device scale, then separately
checks an 820px dark window with the saved 20px UI preference.

The gate checks each observed frame for shell animation, input/status overlap,
retired-frame leakage into live chrome, and unexpected full-window recovery.
It verifies native composer input after every transition and injects a stalled
capture to verify bounded dispatch and no late replay. Stable mode (the default and
CI/npm gate) requires one message action capture, no whole-window raster or recovery,
and unchanged shell/sidebar/composer/footer/tool-rail DOM during ordinary same-surface
business rebinds. Split and browser routes may intentionally replace their composer.
`WUU_SWITCH_STABLE_PRESENTATION=0` is only for old-build baseline comparisons, which
require the legacy second retirement capture; it is not the current product gate.
Evidence includes
`presentation-results.json`, compositor PNG frames, final screenshots and logs.
These are synthetic Chromium compositor observations, not physical-display proof.
Presentation capture retains pixels only, never retired provider services. Opted-in
UI registrations and DOM survive business rebinds with newly scoped actions; legacy
modules and intentional code/surface replacement still use bounded capture/recovery.

Workspace business handoffs synchronously stop the previous controller and revoke
its concrete workbench callbacks before activating a successor. Captured native
PTY IDs may finish cleanup afterward: the renderer document retains those joins,
reports failures, and drains them at native shutdown. `flushCleanup()` remains a
full explicit drain. Web-resource cleanup still blocks handoff because destination
IDs can be reused across controllers; this is not a general asynchronous-disposal
policy and does not cancel managed agent processes.

The desktop `session` CI suite runs `terminal-handoff-e2e.cjs` against its existing
build in four isolated modes: held PTY start, held PTY stop, the web ownership
barrier, and native shutdown while an old PTY is still pending. It uses native
input and real IPC/PTYs, checks retained sidebar nodes and successor editability,
and saves build hashes, event records and screenshots without sending inference.
To repeat locally, set `WUU_HANDOFF_COMMIT`, select the existing binary with
`WUU_DESKTOP_CORE`, and run `npm --prefix desktop run test:e2e:terminal-handoff`
with `WUU_HANDOFF_MODE=start|stop|web|quit`. `WUU_HANDOFF_OUTPUT` selects an evidence
directory outside the source tree; the default is under the system temporary
directory. No test command rebuilds the product.

### Fresh-process startup diagnostics

The optional `startup-e2e.cjs` driver starts its monotonic clock before spawning
Electron. Prepare disposable data separately with `WUU_STARTUP_PREPARE_ONLY=1`,
`WUU_STARTUP_PREPARE_DIR` set to a new directory, and the usual turn/sidebar
counts. Preparation uses the existing switch fixture, pins every runtime row to
`permission_mode=standard`, selects conversation 1 by default, and writes a
synthetic-fixture marker. It does not import the desktop application. Prepare a
fresh fixture for every trial, using the same seed core and counts; do not pass
a real WUU home or reuse an Electron profile.

```bash
# Dependencies, production bundles and bundled helpers must already be built.
WUU_STARTUP_PREPARE_ONLY=1 WUU_STARTUP_PREPARE_DIR="$PWD/.tmp/startup-a" \
  WUU_SWITCH_TURNS=3000 WUU_SWITCH_SIDEBAR_THREADS=1500 \
  WUU_DESKTOP_CORE="$SEED_CORE" desktop/node_modules/.bin/electron \
  --no-sandbox --ozone-platform=headless desktop/scripts/session-switch-e2e.cjs
WUU_SWITCH_MAIN="$MAIN_BUNDLE" WUU_DESKTOP_CORE="$TEST_CORE" \
  WUU_SWITCH_BUILD_COMMIT="$UI_COMMIT" WUU_SWITCH_CORE_BUILD_COMMIT="$CORE_COMMIT" \
  node desktop/scripts/startup-e2e.cjs .tmp/startup-a .tmp/startup-a-results
```

The measured process uses normal bundled extensions by default. For retained
builds, supply their verified helper paths/source root and preserve the helper
manifest; results record resolved core environments, initialization inventory,
and explicit helper artifact hashes. Safe mode is a separately labeled control.
The configured returning-user fixture is not a pristine first-launch/onboarding
measurement. It uses no real credentials, accounts or inference.

On Linux the driver establishes a 1440×1000 headless display before window
creation. The product chooses its own initial window size; the harness neither
resizes nor manually shows it after navigation. A zero viewport fails as an
invalid rig. Results preserve display/work area, zoom, visibility and compositor
state. The endpoint requires the selected history's final marker, native trusted
input into a visible editable composer, and its draft plus enabled Send over two
animation frames. Physical presentation and OS-cold launch are not claimed.

`startup-results.json` distinguishes parent-spawn, window/navigation, active and
background core requests, main IPC, history DOM, and typed readiness. Core
response bytes and main IPC timings overlap; do not add them. Sync preference
IPC timings cover only the main handler, not renderer roundtrips. Retrospective
PaintTiming entries retain their renderer navigation clock. Renderer CDP counters
start after debugger attachment; earlier parse/evaluation and the first React
commit are uncovered. Helper CPU/IO is unavailable where child enumeration fails.
Keep fresh-process runs separate from ordinary switch, streaming, profiled, and
older diagnostic harness results. Compare the same exact UI when isolating a
core-only change, retain all repetitions, and use the final main revision as the
optimization baseline.

### Desktop diagram rendering

The desktop and shared Web renderer use [Pele](https://github.com/obsidianmd/pele)
for `mermaid` fences. Native iOS/Android and the documentation site still use
Mermaid.js. Keep the desktop Mermaid dependency while the native bundle generator
uses it; changing the desktop lockfile requires refreshing its recorded hash with
`node clients/native/shared-ui/build-mermaid.mjs`.

Pele has its own layout and uses Wuu's CSS theme tokens. Mermaid `themeVariables`,
arbitrary HTML labels, and external Mermaid plugins are not equivalent to the
previous renderer. Links and images in diagram source are disabled. Explicit
flow directions are preserved; diagrams fit the existing preview surface, with
click-to-enlarge and standalone SVG export.

After `npm --prefix desktop run build`, run
`cd desktop && npx electron dev/pele/verify.cjs` for desktop acceptance. It loads
the actual Markdown component across light/dark, 15/20px and wide/narrow cases,
checks streaming/error recovery and exported colors, then opens the production
desktop renderer with a synthetic conversation. JSON results, screenshots and an
exported SVG are written to `desktop/out/pele-acceptance/`.

The same run compares Pele and Mermaid.js in one Electron document: three warmup
iterations and ten measured iterations per source, alternating engine order.
Timings include SVG generation, DOM insertion and forced layout, but exclude
module loading, paint and model latency. It also compares minified standalone
engine bundles, including gzip sizes; these are not whole-app package sizes.

## Native phones and remote services

The active phone implementations are SwiftUI on iOS and Jetpack Compose on Android in [`clients/native`](../../../clients/native/README.md) (Chinese). Their dedicated verification command is:

```bash
bash clients/native/verify.sh all
```

Use `ios` or `android` to select one platform. The script starts an isolated PostgreSQL-backed test environment, builds test hosts, and runs platform tests and builds. Follow the native README for PostgreSQL, Xcode, Java, and Android SDK prerequisites. Passing these checks is not real-device or release acceptance.

The iOS build packages the committed mascot and process-summary resource snapshots. It does not require those snapshots to match the latest desktop sources. Adopting desktop presentation changes is an explicit iOS update; the [shared renderer README](../../../clients/native/shared-ui/README.md) describes regeneration, checking, and visual acceptance.

The older `clients/mobile`, `clients/mobile-web`, and `clients/mobile-app` phone implementations are retired. Some remain in shared Web builds and repository checks; passing those gates does not validate the native apps. Account and relay deployment is separate from local desktop setup; see [remote access](../automation/remote.md).

## CI coverage

[Native mobile](../../../.github/workflows/native-mobile.yml) runs iOS core integration and unsigned simulator/device builds on pull requests and `main` pushes that change the iOS client, shared native fixtures, remote protocol, or Go dependencies. Manual `workflow_dispatch` also runs the existing Android integration, Release builds and lint. These checks do not cover device signing, store distribution, or physical phone interaction.

iOS integration, simulator and device builds run as three independent jobs, each with its own evidence upload. CI uses `bash clients/native/verify.sh ios-core` for the real-server integration lane; standalone `ios` and `all` modes still include the simulator build. A failed job does not cancel the other two.

[The main CI workflow](../../../.github/workflows/ci.yml) selects jobs from the complete PR diff or from `github.event.before` to the pushed SHA on `main`, including deleted files and both sides of renames. A missing, all-zero, unavailable, or non-ancestral push base selects full coverage. Repository contracts and metadata checks must pass before the shared build. For selected non-unit Desktop suites, dependency installation overlaps those checks on the same runner; all branches are joined and failures remain fatal. That runner then produces a source- and hash-verified immutable renderer/core artifact, avoiding a separate producer queue hop; documentation-only and unit-only changes do not install build dependencies. Documentation-only and native-phone-only changes skip the main product suites; native phones keep their dedicated workflow.

Renderer changes run Desktop and Clients because the Web client imports renderer sources. Other desktop changes run Desktop, Clients, and native OS checks. Shared protocol, client core, Go, plugins/SDK, dependency locks outside these scoped directories, build scripts, and unknown paths conservatively run all suites. Runtime Markdown under prompts or plugins is not exempt. Go CI supplies PostgreSQL for database-backed coverage.

Go validation separates static/cross-platform checks, other Go packages, plugin acceptance, and three appserver test shards. Each shard enumerates the compiled package with `go test -list`, partitions all top-level tests, examples and fuzz seed tests by name, and executes its selection with `-count=1`. Inventories are uploaded with the run. To reproduce a shard, run `node .github/scripts/go-test-shard.mjs ./internal/appserver 0 3`; indexes are zero-based. CI contract tests verify exhaustive selection and failure propagation.

The other-Go-packages lane keeps the Makefile package discovery and test invocation, adding only JSON reporting for per-test timing evidence. The `go-package-timings` artifact retains raw stdout/stderr, structured events and a summary; cached results are marked as replayed rather than current measurements. Test and build failures still fail the lane.

Public provider conformance runs independent controller, authority and cooperation groups. Each builds the tested revision, retains its boundary assertions and evidence, and validates its own reports. All Go matrix groups use `fail-fast: false`; their aggregate results still feed `Go check`. Splitting work adds runner demand, so evaluate queue time as well as job execution before claiming a wall-clock improvement.

Windows pull-request packaging uses an explicit CI validation mode with fast level-1 archive compression and no outer installer recompression. The differential-aware inner NSIS archive keeps its format and update settings but also uses fast compression. Installer/ZIP formats, file contents, native-module rebuilding, packaged PTY/runtime verification and evidence remain unchanged. These are validation artifacts, not published releases; their sizes and compression performance are not release-fidelity evidence. Main/tag pushes and manual runs retain the normal release compression defaults.

Linux pull-request packaging limits xz compression to four threads while retaining the existing preset, archive formats, payload and package verification. Only the packaging child receives this validation setting; other events retain inherited defaults. Compression bytes and sizes may differ from release artifacts. Phase timestamps separate prerequisite builds, packaging and verification so CI measurements do not attribute the whole packaging step to compression.

Desktop validation runs eight independent Linux jobs in parallel: two unit shards with type checks and renderer recovery; file/response selection; conversation corpus replay; image/stream/resize layout; session/core interactions; session lifecycle; and shell/onboarding/settings. Unit shards start directly after selection without waiting for an artifact they do not use. Non-unit jobs verify and consume the same-run build artifact; each journey retains its own Electron profile, Xvfb display, and evidence uploads. The session and shell jobs use three bounded, isolated workers, retaining all eleven session and twelve shell journeys. The lifecycle job retains all six journeys in three isolated lanes: presentation alone; switch followed by archive; and request lifecycle, footer and terminal handoff. All workers are joined before evidence upload, including failures. Layout keeps two batches to limit contention in motion-continuity checks: feature/inspection alongside resize, then stream/image, with private displays and original journey deadlines. File-selection CI runs the same four visual variants in two isolated processes and joins exactly 24 unique cases; only declared flat PNG/JSON/log evidence is uploaded, never child profiles. Annotation acceptance keeps its unsharded four-variant command. Corpus replay balances all twelve samples across three private workers, joins all results, then retains the separate text-only sample-02 replay even when a worker fails. The stable Desktop gate requires every selected unit and E2E partition to succeed. A failed group does not cancel the other groups. `Desktop check` remains the stable summary and rejects any failed or cancelled selected group.

For changes only to standalone E2E entrypoints listed in [the suite map](../../../.github/scripts/desktop-ci-suites.json), CI selects the union of their groups without unrelated Clients/native checks. Shared helpers, preloads, fixtures, production code, styles, dependencies, CI configuration, and unknown paths keep the conservative full-group fallback. This avoids assuming that component filenames describe their complete dependency graph. No test commands, assertions, scenario matrices, or evidence uploads are removed; manual runs execute every group. Extend the map only after verifying that an entrypoint is not a shared helper. Run `node --test .github/scripts/select-ci.test.mjs` to verify selection against temporary Git changes, including deletions and mixed scopes.

For PRs modifying only existing renderer TypeScript/TSX modules (plus optional documentation), the unit job selects tests through parsed import/export dependencies, including re-exports, static dynamic imports, configured Vite aliases, and setup-file dependencies. Vitest supplies the actual test inventory. Tests with computed loading, filesystem/process execution, parse failures, or unresolved local imports are retained conservatively. No affected consumer means the full unit gate runs. Selection evidence is uploaded as `unit-dependency-selection`; test execution failures are never retried as a way to pass.

Styles, assets, test setup, runtime plugin modules, new/deleted/renamed files, dependencies, configuration and mixed scopes retain full unit coverage. Type checks, development-launcher checks, serialized Git-service tests and the existing E2E groups remain in place. The E2Es load the complete App and share its dependency closure; static imports do not justify skipping a group simply because a test does not open a particular page. Run `node --test desktop/scripts/ci-unit-dependencies.test.mjs` after installing Desktop dependencies to check the dependency-selection contract.

Desktop CI installs the Electron binary once before parallel unit tests to avoid concurrent extraction into the same directory. macOS and Windows retain their platform-specific tests on affected PRs and main pushes. macOS also checks packaging when native resources or packaging inputs change.

Main pushes run the same diff-selected Go validation/race/conformance, Desktop unit/E2E, Clients, and native platform validation as PRs, plus Repository check on every push. Existing main-only macOS/Windows packaging and Linux packaging, sandbox and launch gates remain. Manual `workflow_dispatch` runs all checks and all three platform packages. Custom Go race, Swift, and Windows native-module caches are restored on PRs but saved only by successful main pushes on an exact-key miss.

`Go check` accepts skipped Go jobs only when path selection explicitly excludes them. `CI check` requires successful selection and every selected job to succeed; unexpected skips, failures, and cancellations fail the summary. These summaries do not change repository protection rules.

[The documentation workflow](../../../.github/workflows/docs.yml) checks policy and builds the site when documentation, site, landing, or relevant build files change. Pull requests build without deployment; `main` builds deploy to GitHub Pages. Tagged product releases use a separate workflow and do not publish standalone CLI archives.

## Code boundaries

`cmd/wuu` and `internal` contain the CLI and Go core. `desktop` owns Electron main/preload, renderer UI, IPC, and packaging. `packages/protocol` holds shared client protocol types; `clients/core` implements UI-free remote behavior. The official TypeScript plugin SDK lives in `packages/plugin-sdk`; bundled implementations live in `plugins`. `internal/sdk` is the internal application-embedding facade for the Go host, not a plugin authoring API. Other language runtimes can implement the same language-independent JSONL process contract.

Keep Electron APIs in the desktop shell. A new shell should communicate with `wuu app-server` through its [protocol](../integrations/app-server-protocol.md), rather than importing desktop internals or creating a separate core. Update both language versions of affected public docs with behavior changes; [documentation maintenance](../../../docs/README.md) describes placement and checks.

### Conversation corpus acceptance

Run `npm --prefix desktop run test:e2e:conversation-corpus` to build the current
checkout and replay twelve sanitized local conversation excerpts through the
existing UI tour. macOS uses the checkout's Wuu Dev host with an existing signing
identity (`Wuu Dev Signing` by default, or `WUU_DEV_SIGN_ID`). If none is available,
set `WUU_DEV_SIGN_ID=-` for ad-hoc signing. Acceptance never creates a signing key,
imports a certificate or changes keychain trust. Linux needs a graphical
session or `xvfb-run --auto-servernum`; CI supplies `-- --no-sandbox`.
`npm --prefix desktop run test:corpus` checks the package's sharing boundary.

The package lives in `desktop/scripts/fixtures/conversation-corpus/corpus.json`.
It preserves original wording, Markdown, whitespace, response order and tool-call
counts, with targeted replacements for identifying names, private services,
credential fragments, paths and historical references. Original session IDs,
provider configuration, hidden reasoning, tool arguments/results and attachments
are not included. Tool calls execute only reads of a disposable synthetic file.
Model labels describe the recorded source; replay uses one scripted local
provider, so this does not verify vendor protocols or current model behavior.

The runner pauses at partial and complete target responses and before final
completion, captures light/dark, 15px/wide and 20px/narrow appearances, then
captures the completed answer and reloads the shell to verify persisted history.
Streaming chunks and timing are simulated; original token timing was unavailable.
Each checkpoint binds the expected response step to its protocol item and exact
source text, then scrolls its rendered marker into view and checks its clipped
geometry. Process history is expanded only when the sample includes tool calls.
Page overflow, missing/offscreen content, missing history and renderer errors fail the run. Screenshots
and geometry remain evidence for visual review, not an automatic aesthetic score.

Each run writes screenshots and `corpus-report.json` below
`artifacts/conversation-corpus/`. `WUU_TOUR_OUTPUT` sets an explicit destination;
`WUU_TOUR_MATRIX` overrides appearances, for example `light:15:1280,dark:20:720`.
Use `WUU_TOUR_ONLY=sample-04` to reproduce one sample; the report records the
selected IDs. `WUU_CORPUS_TEXT_ONLY=1` replays just each selected sample's final
answer as a single no-tool turn; reports label this `final-answer-only`, rather
than the original response sequence. CI also runs this regression with sample-02
and uploads both runs in `conversation-corpus-evidence`.
`WUU_CORPUS_SKIP_BUILD=1` reuses a prepared build; `WUU_TOUR_CORE` selects its core.
Only use these overrides when the binaries match the checkout under review.

To add a sample, review the complete local excerpt first, apply targeted
replacements consistently, and compare Markdown structure, newline counts and
length changes locally. Keep raw sources and replacement maps outside the public
checkout. The validator rejects unexpected fields, common secrets and non-example
HTTP URLs; it cannot establish that arbitrary prose is safe to share. Review each
new sample manually. Keep source claims in sample text as historical fixture
content, not current product documentation. No real account or model key is needed.


### Interruption recovery fixtures

Run `go test -race ./internal/appserver ./internal/agent ./internal/providers/... -run 'TestTurnContinue|TestRecoveryFaultMatrix|TestFailedStepKeeps|TestExplicitResume' -count=1 -v` for simulated admission, restart, tool-result and provider-protocol recovery.

After installing the locked desktop and `clients/mobile-web` dependencies, run `node desktop/scripts/continuation-recovery-e2e.mjs`. It uses Chromium headless, production Composer/notice components and synthetic callbacks. Set `WUU_HEADLESS_CHROMIUM` to an existing headless Chromium executable when needed; the script does not install one. Screenshots and `report.json` are written to ignored `artifacts/issue-903/ui/` (`WUU_RECOVERY_OUTPUT` overrides it). The matrix covers light 15px/wide and dark 20px/narrow recovery states plus duplicate-click suppression. This component fixture complements the public RPC/HTTP Go tests; it does not verify native Electron, live model behavior or an actual network outage.
