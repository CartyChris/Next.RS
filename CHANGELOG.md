# Changelog

## Unreleased

- `forge linux doctor|list|add` and `examples/linux-lab` (template `linux`): a real Linux 7.3.8 aarch64 guest (unkernel 0.3.0, BusyBox base) booted from a single offline HTML file; kernel embedded once as a lazy chunk (6.6 MB file, 233 kB entry); seeded guest-generated levels validated by a Rust/WASM helper; GPL-2.0 sources listed in SOURCES.md.
- CI: push on `brief/**` and workflow_dispatch; new offline-demos workflow (Chromium, WebKit, Firefox on Linux; Chromium and WebKit on macOS) and a Linux guest job on Node 24.
- Lazy chunks in single HTML: a dynamic `import()` of app code no longer gets inlined into the one script; it becomes a chunk embedded once (packed, inert) in the same `dist/index.html` and decoded on first use by a small hash-pinned loader (`blob:` modules in dependency order, shared chunks once, import cycles rejected with the chunk names). Workers and `data:` asset URLs keep working inside chunks; the offline CSP is unchanged. Without such an import the output is byte-identical to before. `build.codeSplitting` forces it on or off.
- Security (lazy chunks and the import policy): the single-file loader verifies each chunk's SHA-256 (held in its hash-pinned data) before importing it, with a pure-JS SHA-256 where `crypto.subtle` is missing; it reads chunk elements from `<head>` only and stops on a repeated name, so markup injected into the prerendered body can no longer replace the entry or a lazy chunk. `forge inspect` matches the chunk `type` in any letter case and fails on a repeated `data-name`; a NUL byte in a plain chunk fails every build. Imports of Forge's generated files are refused by where they resolve (any spelling, links, a custom `outDir`, case-insensitive file systems), `build.resolve.alias` targets may not point into `outDir`/`distDir`, `build.external` may not name `forge:*` or internal files, ``import(`https://…`)`` is checked like a string, and `build.banner`/`build.footer` follow the eval/remote/internal-import policy.
- `forge inspect` and `.forge/build-report.json` list chunks (`entry`, `initial`, `lazy`; packed and decoded bytes) and `entryBytes`, and scan inside lazy chunks, so `--offline` catches runtime URLs there; `build.budget.maxEntryBytes` limits start-up JavaScript.
- Rolldown options in `forge.config.json`: `build.minify` objects (`compress`, `mangle`, `keepNames`, `removeWhitespace`), `build.sourcemap` `"inline"`/`"hidden"` (single-html: `"inline"` only), `legalComments` (`none`/`inline`), `banner`/`footer`, server-only `external`, `resolve` (`conditions`, `mainFields`, `alias`; `forge:*` cannot be aliased), advanced `chunks` groups, and `treeshake`. All validated; unset keeps today's output. `build.sourcemap: true` now also applies to static builds.
- `examples/ai-harness` loads its ONNX worker (runtime wasm + model) on the first Route through a lazy import, so the single file decodes about 0.25 MB of JavaScript at start-up instead of 20 MB (the 6.9 MB file stays the same size).
- Added `forge inspect <file.html> [--json]`: section sizes, inlined `data:` payloads and duplicates, workers, WASM and runtime URLs of a single HTML file (compressed scripts are unpacked), classified as `self-contained-offline` or `connected-client`.
- Added strict offline single-HTML builds: `forge build --target single-html --offline` or `build.offline` fails on any runtime URL not allowed by `build.offlineAllow`, removes the failed artifact, and adds a hash-pinned Content-Security-Policy `<meta>`.
- Single-html builds write `.forge/build-report.json` (sizes, payloads, URLs, largest modules and npm packages with licenses) and enforce `build.budget` (`maxBytes`, `maxGzipBytes`).
- Hash-mode routing resolves paths against `file:///` instead of a placeholder `http://` base, so the client runtime contains no network URL.
- `forge inspect <file.html> [--json]` lists what a single HTML file holds: sections, embedded payloads by type, duplicate bytes, workers, WASM and every URL with its class (runtime, allowed, reference).
- `forge build --target single-html --offline` (or `build.offline`) fails on runtime URLs, leaves no artifact behind, and pins a hash-based CSP with `connect-src data: blob:`; `build.offlineAllow` lists exceptions. URLs only in comments or library error messages are classed as references, so React and three.js apps need no config.
- `.forge/build-report.json` for every single-HTML build, and `build.budget` (`maxBytes`, `maxGzipBytes`) size budgets.
- Static files: single `Range` requests (206/416, `If-Range`), `Last-Modified` / `If-Modified-Since`, `Vary` on 304; fixed `Accept-Encoding` q-values (`gzip;q=0.5` is now accepted).
- `remainingBudget(capacity, usage, reserve)` in forge:ai and `nextrs::budget::remaining_budget` in Rust, checked against shared vectors.
- forge:file: `useDocument` versioned documents (`version`, `migrate`, readable `error` for newer files) and draft recovery (`draft: true`, `restoreDraft`/`discardDraft`); pure `encodeState`/`decodeState`/`migrateState`.
- forge-ui: `ActionFan` expanding action button; `rust-glass` look; `glass-rim`/`glass-tint` tokens.
- Relay: palette entries for every gallery section and component with `?c=` deep links; real Copy theme / Copy link with a manual-copy fallback; Reset and Compare; saves itself as a portable document.
- `forge new -t course`: Beacon Course, an original 3D course game (seeded solvable levels, deterministic fixed-step sim, versioned save/resume, three.js WebGPU→WebGL2 or Canvas2D renderer switchable live). docs/GAME.md.
- `examples/ai-harness`: an offline document router running a real ONNX model (trained in numpy on original MIT data) on ONNX Runtime Web 1.31.1 in a worker, with parity tests against Python onnxruntime and redacted session export.
- `forge test` skips files that import `node:` modules.
- Forge UI: Tabs and SegmentedControl get a glass lens (press and drag previews the nearest enabled option, release commits once, Escape or pointercancel restores; native semantics, RTL, keys and disabled options kept). Slider gets a velocity lens and exact step/bound snapping. New `MaterialPreview`; every glass control takes `solid`, and reduced transparency, forced colors and missing `backdrop-filter` fall back to opaque.
- Relay: "Glass interactions" section under rust-glass, with a HUD settings overlay that pauses a Canvas2D scene without a time jump.
- Beacon Course: optional Babylon.js 9.40 renderer and Rapier 0.21 physics, each in its own offline single-HTML variant with its own lockfile (`examples/course/variants/`), plus a 23 kB Canvas2D-only variant; the default build and `forge new -t course` ship neither engine. A beacon GLB both 3D renderers load from embedded bytes; shared click-to-pick.
- `examples/python-lab`: MicroPython (WASM) in a Worker inside one offline HTML file builds seeded three.js geometry and does the Python pre/post-processing around ONNX Runtime Web, with timeout/cancel by restarting the worker, bounded output and Python line numbers. Pyodide 314.0.8 evaluated (boots offline in Node) but not embedded: single-HTML builds only start classic workers.
- `forge rattle doctor|init|check|report` (opt-in, Rattle rev 3237c14) and the read-only MCP tool `forge_rattle_report`. Templates are not checked against upstream and no proof has run; `check` exits 3 with NOT RUN when no Bazel/x86-64/AVX2 runner is present.
- `forge inspect --allow <prefix>` and automatic use of a project's `build.offlineAllow`.
- `examples/ai-studio`: opt-in Effect 4.2.1 workflow (bounded concurrency 2, per-item timeout, tagged errors, structured cancellation, versioned resumable checkpoint) on forge:ai's mock provider; it is the whole offline single-HTML build.
- `examples/ai-studio`: LiveKit (livekit-client 2.26.3) connected voice page and `/api/livekit/token`, a 10-minute HS256 token behind a session check and a `studio-` room prefix. livekit-client stays out of the SSR and offline bundles.
- Relay: `/api/docs` document API (passcode session cookie, If-Match/412 conflicts, 256 KB limit, version migration on read, per-client guessing brake) and a doc-sync client with an offline queue and a Keep mine / Use server banner; server build only.
- Security: socket and API worker pinning uses the decoded, normalised path, so `%XX`, `//` and trailing-slash aliases share one worker (they could previously split a room or race an If-Match write).
- `request.remoteAddress`: the TCP peer IP for API and socket routes; never read from forwarded headers.
- Offline single-HTML: inline scripts are LF-normalised before hashing; a NUL byte fails the build with its offset. `forge inspect` counts comments inside strings only in template literals.
- `forge rattle`: rejects symlinked input roots, non-regular files and a symlinked run log.
- `forge doctor [--json] [--feature <name>] [--target <t>]`: each feature's prerequisites with exact fix commands, and an early check of the project's config against the target.
- `forge new -t ai-harness` (offline ONNX document router); templates can carry binary files, written byte-exact.
- `forge inspect`: `$schema`/`$id` identifiers are references, so `forge new -t pocket` builds `--offline` with no config.
- Docs: QUICKSTART, MAC_CHECKS runbook, RELEASE_MATRIX, generated third-party license inventory (`scripts/license-inventory.mjs`). Tests: `tests/browser/offline-demos.mjs` opens each demo over file:// with external requests blocked, runs a smoke per demo, checks that corrupted WASM shows an error, and saves screenshots.

## 2026-11-29 — Offline catalogs, native notes and procedural assets

- Added the dependency-free `pocket` template. Its JSON Schema, field-level validation and searchable catalog let a model customize one data file and build a standalone HTML app.
- Added the `native` desktop template with a React view, Tauri commands and local SQLite persistence. Its browser preview runs from the same frontend.
- Added short workflow sections to the CLI and MCP, plus shared template-specific startup commands. Use `forge docs --read workflows --outline` to pick a task.
- Added `SearchInput` to Forge UI and wired it to the Relay services table with keyboard clearing and live result counts.
- Model Lab now accepts user-defined lathe profiles, writes compact indices when the geometry permits, and redraws paused views only when needed.

## 2026-11-26 — Rust rendering and portable mesh authoring

- Added `forge new --template models-rust`. A dependency-free Rust/WASM renderer drives WebGL2 through two browser imports. It draws one indexed mesh with lighting, wireframe, or surface-normal shading.
- Added `models-mixed` to switch between Rust and Three.js while retaining the current mesh, pause state, and inspection settings. Each renderer reframes its camera. The existing `models` template continues to use Three.js with WebGPU and WebGL2 fallback.
- Kept mesh ABI v1 and the shared controls, adaptive resolution, and GLB exporter. Added validated mesh JSON import for JS/TS, Python, and server-produced geometry. The Python tools generate a chess pawn, convert triangulated OBJ, and optionally extract geometry from a bounded, single-mesh static GLB.
- Added both templates to Forge's CLI and MCP template catalog. All three model profiles build for the Next.RS server, static hosting, and offline single-HTML distribution. The measured standalone files were 209,235 bytes for Rust, 399,380 bytes for Three.js, and 428,200 bytes for the combined editor.
- Expanded CI to exercise all three templates in Chromium and WebKit. Local verification passed 132 framework tests, seven native mesh/renderer tests, 40 JavaScript and Python integration tests, 50 browser check groups, and eight static-host cases. Physical iPhone performance and hardware WebGPU remain unmeasured.

See the [renderer and authoring guide](docs/MODELS.md) for the supported asset subset, API examples, and reproduction commands.
