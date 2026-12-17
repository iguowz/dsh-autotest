# dsh-autotest

[简体中文](README.md) | **English**

A host-driven, multi-channel UI automation plugin and toolkit for DSH. It supports Android, Web, WebView and optional iOS targets, with controlled writes, leases, deterministic assertions, linear DSL cases, redacted evidence, element memory, task queues and schedules, plus a workbench UI.

## Showcase

The interface is available in Simplified Chinese and English, and can follow DSH or the system language.

| Device overview and task dispatch | Remote debugging and controlled actions |
|:---:|:---:|
| ![Device overview](assets/readme/workbench-overview.png) | ![Device detail and controlled actions](assets/readme/workbench-detail.png) |
| **Test task queue and live progress** | **Environment settings (English; read-only status separated from editable settings)** |
| ![Test tasks](assets/readme/workbench-tasks.png) | ![Environment settings in English](assets/readme/workbench-settings-en.png) |

## Install and enable

```bash
npm install dsh-autotest
```

Enable the plugin in a DSH profile:

```yaml
- insert:
    - id: dsh-autotest
      name: dsh-autotest
      config: {}
```

Requirements: Node.js `>=26.13.1`, pnpm `10.28.0`. `@deepseek-ai/dsh-tools` and `playwright` are optional peer dependencies enabled for the channels you use.

## Entry points

- **DSH plugin**: `dsh-autotest`, loading `cordis.patch.yml` and the client bundle.
- **MCP**: `dsh-autotest mcp-serve` over stdio when `features.mcp_bridge=true`, or set `mcp_bridge:true` in DSH to use the host-mounted Streamable HTTP server.
- **CLI cases**: `dsh-autotest run-case <case.json>`.
- **AI operating guide**: published as `skills/dsh-autotest/SKILL.md`.
- **Dependency doctor**: `dsh-autotest doctor` checks Node, SQLite, MCP SDK, optional peers, ADB and enabled features; MCP exposes the read-only `auto_doctor(probe?)` tool.

## AI quick workflow

```text
auto_targets → auto_attach → auto_find_element(compact candidates)
→ auto_lease → auto_act(stable cmd_id) → auto_case/auto_evidence
→ auto_lease(release) / auto_attach(detach)
```

Highlights:

- `auto_find_element` filters the complete redacted safe tree with deterministic fuzzy matching and returns only compact candidates and short selectors. `auto_state` and `auto_query` default to `compact=true`.
- Element memory: teach explicitly with `auto_memory(action="remember", memory_key, by=selector)`. Successful hits refresh candidates and counters; consecutive misses are soft-quarantined; an explicit fallback success restores the record. Sensitive elements, coordinates, refs, XPath and CSS are never persisted.
- Writes require a valid caller-owned lease and a unique `cmd_id`. `ACTION_UNCERTAIN` is never replayed automatically; high-risk operations require explicit user authorization.
- Schedules: `auto_schedule(action="list|save|enable|disable|run_now|delete")`, constrained by the task-service feature flag, validation, approval and safety policy.
- MCP metadata stays compact; titles, annotations and output schemas are generated from one schema definition.

## Local development

```bash
pnpm install --frozen-lockfile
pnpm verify                 # typecheck + lint + format + coverage + build
DSH_AUTO_PERF=1 pnpm test:performance
DSH_AUTO_E2E=1 pnpm test:e2e
```

`pnpm verify` is the release gate. See `package.json` scripts for other gated suites.

Run the doctor first on a new machine or while troubleshooting:

```bash
dsh-autotest doctor              # human-readable checks; exit 1 when a required dependency fails
dsh-autotest doctor --json       # structured report for CI or collection
dsh-autotest doctor --offline    # skip external commands such as adb
```

For real Android devices, enable `targets.uiautodev.enabled=true` (default `backend:auto`, preferring fast yadb). The bundled `examples/cases/notepad-complex-readonly.dsl.json` requires `com.example.android.notepad` in `safety.allowed_packages`.

## Packaging and publishing

```bash
pnpm clean:dist             # remove dist and .client-build
pnpm build                  # tsc + client bundle
npm pack                    # prepack cleans and rebuilds, producing dsh-autotest-<version>.tgz
node scripts/npm-pack-contract.mjs pack-list.txt   # validate the tarball contract
```

The package contains only runtime `dist`, `cordis.patch.yml`, `locale`, `icon.svg`, the project Skill, README files, LICENSE, gallery images and `package.json`. Source, tests, coverage, test-results and source maps are excluded.

### GitHub Actions

- `.github/workflows/ci.yml`: on push/PR runs `pnpm verify`, packs the npm tarball, validates its contract and uploads artifacts. The packaging summary includes the package name, version, description, license and repository URL.
- A push to `main` or a manual `workflow_dispatch` runs the release job after verification: it generates release notes from the `package.json` description and git log, creates the annotated `v<version>` tag and a GitHub Release, and attaches the tarball as a release asset.
- Before publishing, the release job checks whether that version already exists on npm. If it is absent and the `NPM_TOKEN` repository secret is configured, it runs `npm publish --access public --provenance`; existing versions are skipped to avoid duplicate releases. The `package.json` version must match the tag being created.

## Workbench

The AutoTest workbench provides device overview, live preview and controlled actions, tree/element inspection, case library, reports, element memory, tasks/schedules and safety policy. It supports:

- Chinese/English switching: follow DSH, follow system, Simplified Chinese, English;
- Environment settings grouped into read-only runtime status and editable settings;
- Memory failure/quarantine explanation and recovery, plus lease release and control-attachment exit.

## License

[MIT](LICENSE)

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for UI font, icon, screenshot and dependency provenance. The project bundles no font files or third-party icon libraries; the UI uses system fonts and original project artwork.
