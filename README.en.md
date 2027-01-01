# dsh-autotest

[简体中文](README.md) | **English**

A host-driven, multi-channel UI automation plugin, CLI and MCP toolkit for DSH. It covers Android, iOS, HarmonyOS, Web and WebView targets, bringing **controlled actions, deterministic assertions, replayable cases, redacted evidence and low-token AI tools** into one runtime.

> Design principle: **humans own goals and boundaries, AI finds and acts, the runtime enforces leases, evidence and exit paths.** High-risk operations require explicit authorization, and uncertain writes are never replayed automatically.

## Showcase

The interface is available in Simplified Chinese and English, and can follow DSH or the system language.

| Device overview and task dispatch | Remote debugging and controlled actions |
|:---:|:---:|
| ![Device overview](assets/readme/workbench-overview.png) | ![Device detail and controlled actions](assets/readme/workbench-detail.png) |
| **Test task queue and live progress** | **Environment settings (English; read-only status separated from editable settings)** |
| ![Test tasks](assets/readme/workbench-tasks.png) | ![Environment settings in English](assets/readme/workbench-settings-en.png) |

## Highlights

- **Multi-channel devices and browsers**: Android ADB, uiautodev (default `backend:auto`, preferring fast yadb and falling back to a11y; the same service also exposes iOS and HarmonyOS platforms), uiautomator2, Playwright Web, Android WebView CDP, optional Appium/WDA, and the iOS `iphone-control` CoreDevice MCP channel (`targets.iphone_control`, launched over stdio via `iphone-control mcp`). It provides a UI element tree, tap/swipe, text input, `enter`/volume/Home keys and `launch`, but not `back`, install/uninstall, `navigate`/`switch_context`, `foreground_app` or metrics. The uiautodev 1.26+ anonymous session handshake is handled automatically: nickname (`dsh-autotest`) before control occupancy, a presence session addressed by `session_id` for reads and actions, and occupancy release on idle/detach. iOS Appium/iphone-control targets without a discovered bundle scope are bound to the only allowed iOS bundle when unambiguous, or explicitly via selector `{"kind":"ios","app":"<bundleId>"}` (required with multiple allowed bundles or a blacklist). iphone-control paired captures use a verified elements-before → screenshot → elements-after proof, map coordinates from the actual screenshot and point geometry, and send typed text with `secret` so it is not echoed.
- **Low-latency Android ADB capture**: when an ADB session opens, the adapter automatically probes for the device-side resident uiautomator2 service (`/data/local/tmp/u2.apk` or the installed `com.github.uiautomator2` package, using `targets.uiautomator2.device_port`, default 9008). It fetches the UI hierarchy over JSON-RPC `dumpWindowHierarchy` (reusing the resident UiAutomation instead of restarting `uiautomator dump` per capture) and JPEG screenshots via `takeScreenshot` are compressed on the device; on-device measurements drop tree reads from ~1.7s to 0.2–0.4s and screenshots from ~2.1s to ~0.2s. When u2.apk is absent, server startup fails, RPC calls error, or `targets.android.uiautomator2_resident=false`, it transparently falls back to the original `uiautomator dump` + `exec-out screencap -p` path with unchanged pairing proof and redaction semantics. Idle suspend, session close and adapter dispose terminate only the service this adapter started and remove its port forward; an externally started service is reused and left running. Animated screens (video/games) may make `uiautomator dump` wait for idle: the primary accessibility capture gets a 6s budget (a full dump takes ~2.5s on real devices, leaving headroom for scrolling/animations) and only falls back to a structure built from the `dumpsys activity top` View Hierarchy (class/bounds/resource-id/clickable/visible flags only) after the primary path genuinely fails or times out, briefly caching that path (8s) for the same foreground and filling missing labels from the most recent full accessibility hierarchy by resource id/bounds; the adapter never proactively prefers raw dumpsys output just because the screen is animated, so the element list continues to come from the primary accessibility tree. Image-only samples without structure no longer throw inside FrameGate or close the session, and Explorer preview refresh renews subscription TTL and tells the client to resubscribe when a session closes/enters Idle.
- **Humanized input**: the top-level `humanize` option defaults to `true`. Element clicks pick a deterministic per-command random point inside the control bounds (with padding; tiny controls fall back to centre and point targets stay exact). Swipes use a denser multi-point curved path with light jitter (by distance 10–24 segments, 11–25 actually dispatched points) on Android ADB (resident u2 `swipePoints`), uiautomator2, Appium/WDA (W3C multi-step `pointerMove`), Playwright (multi-step mouse/touch moves) and WebView CDP; uiautodev and iphone-control keep their original straight-endpoint swipe because their gesture API only accepts from/to. When an older resident u2 service does not support `swipePoints`, the ADB path falls back to `input swipe` instead of losing the action. Total swipe time is calibrated to the requested `duration_ms`: ADB/u2 chooses point count and per-segment steps from a measured per-step device cost model (the old 5ms/step formula stretched a 300ms gesture beyond 1s), Playwright/WebView pace moves against absolute target times (subtracting protocol overhead), and Appium sums W3C per-segment durations to match the target. Set `humanize:false` to restore exact coordinates and straight swipes. It can also be toggled in the workbench under “Environment settings → Editable settings → Simulate human input”; saving persists the choice and hot-applies it to all adapters without restarting the plugin.
- **AI-friendly element lookup**: `auto_find_element` performs deterministic fuzzy matching over the complete redacted safe tree and returns only a few compact candidates, short selectors and match reasons. `auto_state` and `auto_query` default to `compact=true`, avoiding full trees or long XPath strings in model context.
- **Correctable, cross-channel element memory**: only safe stable locators are stored; each record also keeps the platform and transport used when it was written (older records may omit transport; the context hash is unchanged). Successful hits refresh candidates and counters; consecutive misses are soft-quarantined; explicit reconfirmation or a successful fallback restores the record. Sensitive elements, coordinates, refs, XPath and CSS are never persisted. The workbench memory page can switch to "All devices / terminals" or filter Android (ADB/uiautodev/uiautomator2), iOS (Appium/WDA/uiautodev/iphone-control), HarmonyOS, Web (Playwright) and WebView (CDP), search offline and export HTML/CSV/Excel/JSON with channel columns. MCP `auto_memory(action:"search")` queries every channel without a live target.
- **Safe writes and exit paths**: caller-owned valid leases, unique `cmd_id`, idempotent command ledger, and `ACTION_UNCERTAIN` is never replayed. Leases and control attachments are released on exit. An empty whitelist means unrestricted (blacklist still wins); when a whitelist is configured only listed entries not covered by the blacklist are allowed. Whitelisted software (or when the whitelist is empty) can be installed/uninstalled directly, subject to `allow_install`/`allow_uninstall`, `allowed_apk_dirs` and APK package verification. High-risk packages/origins/shared writes are constrained by policy; system keys/navigation are allowed by default and may be explicitly disabled. Whitelist and system-key authorization goes through `auto_authorize` with explicit user consent, is persisted and hot-applied; blacklists and redaction cannot be relaxed.
- **Linear DSL cases and evidence**: waits, assertions, click/input/swipe/key actions, metrics collection, step retries and redacted evidence packages. Reports include step duration, error codes, element-memory outcomes and a traceable timeline. Action steps include **smart post-action waiting**: an immediate unpaired fast sample is triggered after dispatch, and the same step settles once a UI change is seen and stays quiet for `quiet_ms`; no-change actions no longer burn the full timeout. Fast samples fetch images and UI trees/window metadata in parallel on ADB, uiautodev, uiautomator2 and iOS Appium/WDA, and skip issuing another capture when the remaining quiet window cannot finish it, further shortening post-action waits and reducing device contention. Assertions and queries reuse live executable frames instead of waiting seconds for a paired static frame. Explicit wait actions such as `wait_stable` set in a case are preserved and executed unchanged. Before-action screenshots in the evidence timeline overlay the confirmed click point or swipe path (start/end, duration and double-click count) in screenshot pixel space across Android, Web (Playwright) and WebView, including in the lightbox; humanized swipes record their actual dispatched trajectory points in `swipe.points` (mapped to `image_px`) and the detail view draws the polyline and sampled dots, while legacy evidence without `points` keeps the straight arrow. After-action/failure screenshots and legacy evidence remain unchanged. After-action screenshots only accept samples started after action dispatch completed; for a swipe, background paired capture is paused after return and fresh samples are taken until two consecutive frames are basically stable (allowing up to 2% pixel change such as clock/cursor/small animation and up to 5% safe-tree structural node differences such as text/counter/minor node add/remove — hashes need not be identical), so `steps/NNN_after.jpg` shows the screen after swipe and page/scroll animation settle rather than a mid-swipe or pre-action frame; when the time budget is exhausted the latest captured frame is used.
- **Workbench and tasks**: device overview, live preview, tree/element inspection, case library, reports, element memory, schedules, concurrency limits and safety policy. Chinese/English UI; environment settings separate read-only status from editable controls. The detail page layout adapts to the actual visible area of the host session (height derives from the host viewport and composer-height variables; the preview scales and scrolls independently when the window, split view, or composer changes), and the inspection module sits below the preview area. The element list prioritizes labeled elements: unlabeled interactive containers get a synthesized display label from their descendant text and participate in sorting with it; nested/duplicate nodes sharing identical position and size are merged (preferring a labeled representative, then an interactive one when both are labeled, then the more specific/deeper control); it projects up to 2000 deduplicated elements and 2000 structure nodes with a truncation count hint when the limit is reached. On animated pages, when the element structure stays stable across complete samples, refs and element boxes are issued per element even without a static frame; when the foreground app hierarchy is temporarily unavailable it never falls back to another app/launcher hierarchy.
- **MCP and dependency doctor**: stdio or host-mounted MCP (prefer native `auto_*` inside DSH; external clients use the MCP prefix or on-demand loading; servers rewrite tool names and shared guidance from `tool_prefix`), compact metadata, a project Skill, plus `auto_doctor` and `dsh-autotest doctor`. `auto_setup_dependency(status)` reports detection/permission state and official guidance for ADB, uiautodev, uiautomator2, Appium, WDA, Playwright and iphone-control; `auto_doctor` / `dsh-autotest doctor` only check runtime, Node SQLite, MCP SDK, ADB/iphone-control commands, the Playwright module, feature switches, effective safety policy and data directories — they do not probe every third-party service. Installing ADB or other software/dependencies and enabling/starting software require explicit user authorization through `auto_setup_dependency` (a native DSH approval dialog, or MCP pending `request_id` + `question` → `confirm(user_confirmed=true)`). Install consent and enable consent are recorded separately; the plugin never downloads, installs or starts software automatically. Only dependencies required by the target channel block that channel: a missing ADB never blocks target discovery or operation through Web (Playwright) and other channels.

## Requirements and dependency links

- Node.js `>=26.13.1` (built-in `node:sqlite`)
- pnpm `10.28.0` (development and lockfile)
- DSH `^0.4.0-rc.1` (Host plugin, native `auto_*` tools, and client panel)
- Optional peers: `@deepseek-ai/dsh-tools`, `playwright`
- Android channels require ADB/uiautodev/uiautomator2 and an available device/emulator; Web channels install Playwright browsers as needed; iOS requires external Appium/WDA services, or `targets.iphone_control` with the `iphone-control` CLI and its CoreDevice daemon (see the iphone-control project for platform requirements); HarmonyOS connects through a uiautodev service with its harmony driver enabled (uiautodev manages hdc/uitest).

Key runtime dependency: `@modelcontextprotocol/server` (MIT).

## Installation and deployment

### 1. Install from npm

```bash
npm install dsh-autotest
# or with pnpm
pnpm add dsh-autotest
```

### 2. Enable the plugin in a DSH profile

```yaml
- insert:
    - id: dsh-autotest
      name: dsh-autotest
      config: {}
```

Example least-privilege configuration:

```yaml
- insert:
    - id: dsh-autotest
      name: dsh-autotest
      config:
        features:
          target_explorer_ui: true
          mcp_bridge: true
        safety:
          allowed_packages:
            - com.example.android.notepad
        targets:
          uiautodev:
            enabled: true
            endpoint: http://127.0.0.1:33299
            backend: auto
          # iOS CoreDevice MCP channel (disabled by default; command must be on PATH or an absolute path)
          iphone_control:
            enabled: false
            command: iphone-control
            args: ["mcp"]
            default_timeout_ms: 30000
```

Reload the plugin and confirm `auto_doctor` or `dsh-autotest doctor` passes.

### 3. Deploy MCP

- **DSH host**: set `features.mcp_bridge: true`; the host mounts Streamable HTTP.
- **Standalone stdio**: create a config with `mcp_bridge` enabled and run:

  ```bash
  dsh-autotest mcp-serve --config ./dsh-autotest.config.json
  ```

  Stdout carries JSON-RPC only; diagnostics go to stderr. The principal is generated per connection and cannot be forged through tool arguments.
- Add the bundled [project Skill](skills/dsh-autotest/SKILL.md) to the AI skill directory to reduce trial-and-error and token consumption.

### 4. Self-check the deployment

```bash
dsh-autotest doctor              # human-readable checks; exit 1 if a required dependency fails
dsh-autotest doctor --json       # structured report for CI or collection
dsh-autotest doctor --offline    # skip external commands such as adb
```

### 5. Standalone browser workbench without a DSH host

Clients that only need MCP do not have to start the UI. When a graphical workbench is desired, launch it from any local terminal:

```bash
dsh-autotest ui --config ./dsh-autotest.config.json --port 43110
# open http://127.0.0.1:43110/
```

- The config must set `features.target_explorer_ui=true`; without `--config`, defaults enable only this feature.
- The standalone server binds only `127.0.0.1` / `localhost` / `::1` and rejects non-loopback hosts, cross-origin requests and DNS rebinding; it never exposes the UI to the network.
- The page ships a React vendor bundle and the real client bundle, independent of DSH module loaders, pages and sign-in.
- APIs reuse the same `ExplorerHttpHost`: connection auth, previews, leases, controlled actions, cases, reports, memory, tasks, schedules and safety policy are real implementations.
- `--data-dir <dir>` isolates standalone data; defaults follow the CLI plugin data directory. Ctrl+C shuts down and releases resources.
- `--json` prints the actual URL/port; `--port 0` selects a free port; `--host` accepts loopback addresses only.

## Usage

### Recommended AI / MCP flow

```text
auto_targets → auto_attach → auto_state / auto_find_element(compact candidates)
→ auto_lease → auto_act(stable cmd_id) → auto_case / auto_evidence
→ auto_lease(release) / auto_attach(detach)
```

| Need | Preferred tools |
|---|---|
| Find a control | `auto_find_element` compact candidates, not a full tree first |
| Read current UI | `auto_state(mode="auto")`, compact by default |
| Attachment-free read-only preview | `auto_preview`; live previews may carry a current-frame `ref`, while `stale=true`/`read_only` elements are not executable |
| Exact lookup / assertion | `auto_query`, `auto_assert` |
| Save or reuse elements | `auto_memory(remember/list/forget/search)`, `auto_act(memory_key + by)` |
| Controlled writes | `auto_lease` → `auto_act`; high-risk writes require user approval |
| Safety authorization | `auto_authorize(scope=allow_package/allow_origin/enable_system_keys)`; applies only after explicit user consent and is hot-applied; blacklists/redaction cannot be relaxed |
| Dependency install/enable | `auto_setup_dependency(status/consent/enable/request/confirm/cancel)`; install and enable consents are separate and require explicit user confirmation; nothing is installed or started automatically |
| Regression cases | linear DSL v1 → `auto_case` → `auto_evidence` |
| Schedules | `auto_schedule(list/save/enable/disable/run_now/delete)` |
| Performance and diagnostics | `auto_metrics` / `auto_health` / `auto_local_ai_status` (when enabled) |
| Dependency troubleshooting | `auto_doctor(probe?)` / `dsh-autotest doctor` |

AI guardrails:

1. Operate only authorized targets. Writes require a caller-owned lease. Stop immediately on user cancellation, permission prompts or lease loss.
   On `package_not_allowed`, `origin_not_allowed`, `system_keys_disabled` or similar policy denials, do not probe with altered parameters: call `auto_authorize` to ask the user. Native DSH calls show an approval dialog; external MCP clients receive a pending `request_id` and `question`, must show it to the user and only then `confirm` with `user_confirmed=true`. Blacklists, wildcard origins and redaction cannot be authorized away. An empty whitelist means unrestricted (blacklist still wins); a configured whitelist admits only listed entries not covered by the blacklist. System keys/navigation (`allow_system_keys`) are enabled by default and may be explicitly disabled.
   For ADB or any other software/dependency installation suggestion, and for enabling or starting software: read `auto_setup_dependency(status)` first. To record install consent call `action="consent", dependency, mode="ai|self"`; to authorize enabling/starting call `action="enable", dependency`. Native DSH shows an approval dialog; MCP without UI returns a pending `request_id` and `question`, which must be shown to the user and explicitly approved before `action="confirm", request_id, decision="approve", user_confirmed=true`. Install consent does not imply enable consent; the plugin never downloads, installs, starts services or edits DSH configuration itself.
   Prefer native `auto_*` tools inside DSH; `mcp__dsh_autotest__*` names belong to MCP clients or on-demand loading. If `mcp__dsh_autotest__load_tools` or an unloaded MCP tool returns `unknown tool`, fall back to the native `auto_*` tool instead of retrying; use `auto_doctor` to confirm the latest plugin version is loaded rather than a stale package with the same name.
2. Input text is never echoed or written into evidence. Credentials, payments and publishing content require explicit user consent and dedicated test accounts.
3. `auto_find_element` returns `memory_keys` when existing memory matches. Prefer `test_id` or resource `id` for persisted selectors; never write frame-scoped refs into DSL cases.
4. On failure, inspect `failed_step`, `error`, `memory`, health and evidence before correcting. Never blindly replay uncertain actions.

### Running cases with the CLI

Create a least-privilege config, for example authorizing only the Notepad test package with uiautodev enabled:

```json
{
  "safety": { "allowed_packages": ["com.example.android.notepad"] },
  "targets": {
    "uiautodev": { "enabled": true, "endpoint": "http://127.0.0.1:33299", "backend": "auto" }
  }
}
```

```bash
dsh-autotest run-case examples/cases/notepad-complex-readonly.dsl.json \
  --config ./dsh-autotest.config.json \
  --data-dir ./data \
  --evidence-root /absolute/path/outside/data
```

- `--evidence-root` must be an independent absolute directory and must not overlap `--data-dir`.
- Exit codes: `0` passed with complete evidence; `2` invalid configuration/arguments; `3` step or assertion failed; `4` infrastructure/evidence failure; `5` cancelled; `1` unexpected internal error.
- Examples cover home smoke, search flow, logged-out boundary, FakeAdapter complex regression and a read-only real-device Notepad inspection.

#### Browser case scenarios and the offline playground

Three reproducible real-browser (Playwright) cases ship with the repository; the workbench **Case library → Built-in templates** offers the same templates and runs them only on ready Web targets:

| Case file | Coverage |
|---|---|
| `examples/cases/web-form-validation.dsl.json` | Required-field validation and error feedback, `input` and `set_text`, checkbox, submit echo, dynamic node removal/appearance assertions |
| `examples/cases/web-search-catalog.dsl.json` | Search filtering, dynamic visible counts, `test_id` favorite buttons, hidden rows absent from the safe tree, favorite counter and search reset |
| `examples/cases/web-navigation-iframe.dsl.json` | Link navigation and URL assertions, iframe `frame_path` + `switch_context` switching and return, independent inner/outer controls, navigation again |

Start the built-in offline playground (loopback-only, no external assets or network dependency):

```bash
# Terminal A: default http://127.0.0.1:43179; override with --port
dsh-autotest web-playground
```

```json
{
  "safety": { "allowed_origins": ["http://127.0.0.1:43179"] },
  "targets": { "web": { "playwright": { "headless": true } } }
}
```

```bash
# Terminal B: run a browser case (URLs in the bundled cases use port 43179; adjust them if you change the port)
dsh-autotest run-case examples/cases/web-form-validation.dsl.json \
  --config ./browser-case.json --data-dir ./data-web --evidence-root /absolute/path/evidence-web
dsh-autotest run-case examples/cases/web-search-catalog.dsl.json --config ./browser-case.json --data-dir ./data-web --evidence-root /absolute/path/evidence-web
dsh-autotest run-case examples/cases/web-navigation-iframe.dsl.json --config ./browser-case.json --data-dir ./data-web --evidence-root /absolute/path/evidence-web
```

- Playground pages: `/` (home and links), `/form` (required/checkbox validation and submit echo), `/catalog` (search filtering and favorite counters), `/frame` (with `/frame-inner` child frame). Everything is inline, CSP-protected and non-persistent.
- Typed input belongs to the session secret set and appears as `[REDACTED]` in safe trees and evidence; cases assert stable labels, fixed prefixes and counters (for example “备注：”, “内嵌已确认：”), never the raw typed name or keyword. `element_not_exists` matches only nodes removed from the tree; use `element_visible` for positive visibility.
- After `switch_context`, `auto_find_element`, `auto_query`, actions, and assertions default to the current frame context (it is `["main"]` before any switch, and an explicit `frame_path` still overrides); canonical iframe paths are `["main","iframe-0"]`.
- Clicking “Run browser template” saves/updates the built-in template in the local case library by name, then queues real tasks on all ready Web targets with redacted evidence reports. Start the playground in a terminal first.

#### Automatic trace and report locations

- **Case reports**: Every real case run through `auto_case`, the workbench cases/tasks, schedules, or the CLI `run-case` is written to the plugin StateStore `case_runs` table, with `report.json`/`manifest.json`/`summary.md` and step artifacts under the evidence root. The workbench report center and recent executions read the same database. The data directory resolves in this order: `DSH_AUTOTEST_DATA_DIR`, `$DSH_PROFILE_DIR/data/dsh-autotest` (the DSH profile default), `$DSH_HOME/data/dsh-autotest`, then `~/.dsh/data/dsh-autotest`; the evidence root is `evidence.root_dir` or `automation-evidence/<case_id>/` under the DSH workspace.
- **Action trace**: `auto_act`, Explorer device controls and case steps all enter the command ledger and append `audit_records`: `command.accepted` plus `command.applied`/`failed`/`uncertain`/`cancelled_before_dispatch`. Rows contain only safe projections — action, outcome, duration, target/lease/command IDs, input length, origin, package — never raw input, locator values, URL path/query or output. Cases append `case.started`, `case.finished`, `evidence.completed`/`incomplete`. Android device terminals (`action:"terminal"`) and embedded browser debug input (`action:"browser_debug.*"`) are also traced.
- **Channel consistency**: Android ADB / uiautodev / uiautomator2, iOS Appium/WDA / uiautodev / iphone-control, HarmonyOS uiautodev, Web Playwright and WebView CDP share `ActionService`/`CaseService`/`StateStore`; audit rows correlate through `target_id` with no transport-specific bypass. An audit append failure only degrades health (`AUDIT_DEGRADED`) and never rolls back an action or a generated report; `audit_records` is append-only with its own retention (30 days / 30,000 rows).
- **Isolated tests vs real runs**: automated tests/E2E use temporary `data_dir`/`evidence_root` paths and remove them on cleanup, so they do not appear in your workbench. Never point a real run at a temporary `--data-dir` and delete it; real plugin/MCP runs and CLI runs without an explicit data-dir override persist to the default locations above.

### Workbench

The AutoTest panel includes device overview, live mirroring, controlled actions, tree/element inspection, case library, reports and timelines, element memory, task queue, schedules, environment settings and safety policy. UI languages follow DSH/system or can be fixed to Chinese/English. Environment settings separate read-only runtime status from editable controls and provide a “Simulate human input” card whose saved toggle applies immediately and persists; quarantined memory explains failures and offers “Reconfirm locator”.

Click the **AutoTest brand area** at the top-left to open project documentation (introduction, API, MCP) without adding a sidebar item. Case library, reports and element memory support single and visible-list batch export; report export and HTML sharing include the report summary, individual steps, evidence timeline and artifact list.

## Other AI clients (MCP + Skill)

Besides the DSH plugin, `integrate` generates project-scoped MCP configuration and the `dsh-autotest` Skill for other clients. It enables `features.mcp_bridge=true`, writes `.dsh-autotest/config.json`, and never edits user-global configuration:

```bash
dsh-autotest integrate --list
dsh-autotest integrate claude codex opencode workbuddy qoder hermes reasonix pi
dsh-autotest integrate claude --launcher bin   # prefer the globally installed CLI
```

| Client | Project MCP configuration | Skill location |
|---|---|---|
| Claude Code | `.mcp.json` | `.claude/skills/dsh-autotest/SKILL.md` |
| Codex | `.codex/config.toml` | `.agents/skills/dsh-autotest/SKILL.md` |
| WorkBuddy | `.workbuddy/mcp.json` | `.workbuddy/skills/dsh-autotest/SKILL.md` |
| OpenCode | `opencode.json` (`mcp` local server) | `.opencode/skills/dsh-autotest/SKILL.md` |
| Qoder | `.mcp.json` | `.qoder/skills/dsh-autotest/SKILL.md` |
| Hermes | `.hermes/config.yaml` (`mcp_servers`) | `.hermes/skills/dsh-autotest/SKILL.md` |
| Reasonix | `.mcp.json` | `.reasonix/skills/dsh-autotest/SKILL.md` |
| Pi Coding Agent | `.mcp.json` (with pi-mcp-adapter) | `.pi/skills/dsh-autotest/SKILL.md` |

- Default launcher: `npx -y dsh-autotest@<version> mcp-serve --config .dsh-autotest/config.json`; `--launcher bin` uses the global `dsh-autotest` executable.
- Shared `.mcp.json` files are safely merged once, preserving existing MCP servers. Existing TOML/YAML or non-project Skill files are not overwritten unless `--force` is explicit.
- Repeated runs are idempotent and report `unchanged`; `--json` is script-friendly and `--root <dir>` targets a chosen project directory.
- After generation, trust the project in the client, enable MCP/Skill as needed, and verify with the read-only `auto_doctor` or `auto_find_element`. Platform paths may change between versions; consult the client's current documentation.

## Local development

```bash
pnpm install --frozen-lockfile
pnpm verify                 # typecheck + lint + format + coverage + build
DSH_AUTO_PERF=1 pnpm test:performance
DSH_AUTO_E2E=1 pnpm test:e2e
```

`pnpm verify` is the release gate. See `package.json` scripts for other gated suites.

## Packaging and publishing

```bash
pnpm clean:dist
pnpm build
npm pack                    # prepack cleans/rebuilds and produces dsh-autotest-<version>.tgz
node scripts/npm-pack-contract.mjs pack-list.txt
```

- `.github/workflows/ci.yml`: push/PR runs verification, packs the tarball, checks its contract and uploads tarball and coverage artifacts.
- The `release` job in `.github/workflows/ci.yml`: after `verify-and-pack` succeeds on a `main` push or manual `workflow_dispatch`, it generates release notes, creates or reuses the annotated `v<version>` tag, creates or updates the GitHub Release, and publishes to npm only when that version is not already present.
- Configure repository Secret `NPM_TOKEN` before publishing; tags and releases use the `package.json` version.
- The tarball contains only runtime `dist`, plugin patch, locale, icon, project Skill, bilingual READMEs, LICENSE, gallery images, notices and `package.json`; no source, tests, coverage, test-results or source maps.

## Feedback and contributing

- **Issues**: <https://github.com/iguowz/dsh-autotest/issues>
- **Security vulnerabilities**: use the repository private security reporting channel. Never post tokens, cookies, accounts, real device screenshots or unredacted evidence publicly.
- Before filing an issue, run `dsh-autotest doctor --json` and include: minimal reproduction, expected vs actual behavior, Node/package versions, OS/device model/transport, and redacted error code plus `safe.details`.
- For real-device issues, mention whether uiautodev/yadb is enabled, ADB version and whether the package is authorized. Do not paste raw UI trees or real credentials.
- PRs are welcome: follow the existing architecture and least-privilege boundaries, add tests/docs for changes, run `pnpm verify`, and include performance gate results when touching capture or lookup hot paths.

## Acknowledgements

Thanks to [DeepSeek Harness](https://github.com/deepseek-ai) for the plugin host and tool protocol, to the Model Context Protocol, Playwright, uiautodev, uiautomator2 and Appium/WDA open-source communities, and to everyone who reported issues, validated on real devices or suggested improvements. Controlled writes, traceable evidence and compact AI interaction all benefit from this ecosystem and real-world feedback.

## Donation

If this project helps you, you may donate voluntarily to support maintenance. Donations are completely optional and do not affect features, licensing, issue handling or support priority.

<p align="center">
  <img src="assets/readme/donation.jpg" alt="iguowz donation code" width="360">
</p>

## License notices

[MIT](LICENSE).
