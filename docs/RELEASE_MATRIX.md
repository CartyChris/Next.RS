# Release matrix: branch brief/single-file-2026-12

Status values: **PASS** (run and passed), **FAIL** (run and failed), **NOT RUN** (with the reason). Every result below comes from the evidence files of this branch (`brief-2026-12/evidence/*.md`, 2026-12-20). "Runtime in Node" means the real runtime (ONNX Runtime Web, MicroPython wasm, Rapier wasm, the bundled worker code) was executed in Node, on the same bytes the page embeds where stated, with no browser.

The Linux build environment had **no browser** (Playwright browser downloads blocked), so every browser row is NOT RUN until [MAC_CHECKS.md](MAC_CHECKS.md) results come back. Fill those rows from its results table.

## Environments

| Environment | Versions | Used for |
|---|---|---|
| Linux CI container (build environment) | rustc/cargo 1.97.0, Node 22.24.0, npm 10.9.9, Python 3.13.18 | all PASS rows below |
| macOS (Chris's Mac, M4 Pro) | Node 24, npm 11, cargo 1.97 | NOT RUN: pending MAC_CHECKS.md |
| GitHub Actions (ci.yml) | ubuntu-latest, macos-15, Playwright 1.62.1 | NOT RUN for this branch: not pushed |

## Demos: packaging and size

All built with `forge build --target single-html --offline` and classified by `forge inspect --json` (evidence: stage3-integration.md, security-fixes.md, effect-livekit.md, doc-api.md).

| Demo | Engine(s) | Packaging mode | Bytes | Gzip | Workers | WASM | Classification |
|---|---|---|---|---|---|---|---|
| Relay (`examples/ui-showcase`) | React 19, forge:ui | self-contained offline | 213,907 | 125,995 (measured at 213,359 B) | 0 | 0 | self-contained-offline (PASS) |
| Relay + document API (server build) | forge server, forge:cache | server | n/a | n/a | n/a | n/a | `cargo test --test docsync` PASS |
| Beacon Course default | three.js 0.180.0 (WebGPU, WebGL2 fallback) + Canvas2D | self-contained offline | 247,220 | 223,581 | 0 | 0 | self-contained-offline (PASS) |
| Beacon Course babylon | Babylon.js 9.40.0 + Canvas2D | self-contained offline | 809,620 | 736,774 | 0 | 0 | self-contained-offline with the variant's `build.offlineAllow` (PASS) |
| Beacon Course rapier | three.js + Rapier 0.21.0 (wasm in base64) | self-contained offline | 2,147,683 | 1,945,519 | 0 | 0 | self-contained-offline (PASS) |
| Beacon Course canvas2d | Canvas2D only | self-contained offline | 23,296 | 19,357 | 0 | 0 | self-contained-offline (PASS) |
| AI harness | onnxruntime-web 1.31.1 (wasm, 1 thread) | self-contained offline | 6,983,445 | 6,278,297 | 1 | 1 × 14,848,852 B | self-contained-offline (PASS) |
| AI harness connected mode | forge:ai providers | connected client (server build only) | n/a | n/a | | | separate chunk, absent from single-html (PASS, built.test) |
| Python Lab | MicroPython 1.29.0-6 wasm + ORT-web 1.31.1 + three.js | self-contained offline | 7,455,729 | 6,706,442 | 2 | 2 × 15,298,405 B total | self-contained-offline (PASS) |
| AI studio workflow | Effect 4.2.1, forge:ai mock | self-contained offline | 189,297 | 118,161 | 0 | 0 | self-contained-offline (PASS) |
| AI studio voice | livekit-client 2.26.3 | connected client + server (token route) | n/a | n/a | | | not in the offline file (PASS, built.test); live server: NOT RUN |
| Native Notes | Tauri 2, Rust + SQLite | native | | | | | NOT RUN here (needs macOS/desktop libs) |

## Feature × environment

| Feature | Engine | Mode | Linux: runtime in Node | Chromium | WebKit / Safari | Firefox | macOS |
|---|---|---|---|---|---|---|---|
| Strict offline build, CSP hash, inspect URL classes | forge (Rust) | self-contained offline | PASS (`cargo test --test offline`, 10) | NOT RUN: no browser in build env | NOT RUN: no browser | NOT RUN: not in any suite | NOT RUN: pending MAC_CHECKS |
| Size budgets (`build.budget`) | forge | build | PASS (cargo tests) | n/a | n/a | n/a | NOT RUN: pending |
| `remaining_budget` / `remainingBudget` parity | Rust + forge:ai | runtime | PASS (240 fixture vectors, node + cargo) | n/a | n/a | n/a | NOT RUN: pending |
| HTTP Range / conditional requests | forge server | server | PASS (`tests/range.rs`) | NOT RUN: `<video>` seeking needs a browser | NOT RUN | NOT RUN | NOT RUN: pending |
| Socket pinning, request.remoteAddress, docs brake | forge server | server | PASS (`tests/pinning.rs`, `tests/server.rs`, `tests/docsync.rs`) | n/a | n/a | n/a | NOT RUN: pending |
| forge:file versioned documents + drafts | forge runtime | self-contained offline | PASS (13 node tests) | NOT RUN: real download/reopen needs a browser | NOT RUN | NOT RUN | NOT RUN: pending (Safari Cmd+S step) |
| Relay palette, ActionFan, glass lens | React + forge:ui | self-contained offline | PASS (state machines: 7 + 9 node tests) | NOT RUN: forge-ui.mjs needs a browser | NOT RUN | NOT RUN | NOT RUN: pending |
| Beacon Course sim, saves, renderer switching | sim.js, three.js, Canvas2D | self-contained offline | PASS (50 node tests incl. fake canvases) | NOT RUN: WebGPU/WebGL2 need a browser | NOT RUN | NOT RUN | NOT RUN: pending |
| Rapier vs sim.js physics | Rapier 0.21.0 wasm | self-contained offline | PASS (max deviation 5.7e-2 m at walls, tolerance 0.1) | NOT RUN: wasm init under CSP not exercised | NOT RUN | NOT RUN | NOT RUN: pending |
| Babylon renderer | Babylon.js 9.40.0 | self-contained offline | build only (no render test possible) | NOT RUN: no browser | NOT RUN | NOT RUN | NOT RUN: pending |
| ONNX router inference | ORT-web 1.31.1 wasm | self-contained offline | PASS (bundled worker in node:vm on embedded bytes; max abs diff vs Python 1.19e-7) | NOT RUN: Blob worker under CSP needs a browser | NOT RUN | NOT RUN | NOT RUN: pending |
| Corrupted model / wasm error path | ORT-web | self-contained offline | PASS for the model (readable rejection); wasm: corruption helper self-test PASS | NOT RUN: offline-demos.mjs corrupt check | NOT RUN | NOT RUN | NOT RUN: pending |
| Redacted session export | JS | self-contained offline | PASS (redact tests) | NOT RUN: download needs a browser | NOT RUN | NOT RUN | NOT RUN: pending |
| MicroPython geometry + AI pre/post | MicroPython 1.29.0-6 wasm | self-contained offline | PASS (genuine runtime; matches CPython within 1e-9) | NOT RUN: Blob dynamic import in classic worker | NOT RUN | NOT RUN | NOT RUN: pending |
| Pyodide | Pyodide 314.0.8 | not shipped | boots in Node only; NOT IMPLEMENTED in the page (ES-module loader vs classic workers) | n/a | n/a | n/a | n/a |
| Effect workflow (concurrency 2, interrupt, resume) | Effect 4.2.1 | self-contained offline | PASS (workflow tests with a labelled test double) | NOT RUN: UI-driven run needs a browser | NOT RUN | NOT RUN | NOT RUN: pending |
| LiveKit token route (HS256, 401/429) | pure-JS HMAC in forge server | server | PASS (RFC 4231 + 1000 seeded cross-checks; live 401/200 smoke) | n/a | n/a | n/a | NOT RUN: pending |
| LiveKit voice connect/interrupt | livekit-client 2.26.3 | connected client | NOT RUN: no LiveKit server or agent | NOT RUN | NOT RUN | NOT RUN | NOT RUN: needs a LiveKit server |
| Native Notes desktop app | Tauri 2 | native | NOT RUN: not attempted in the build environment | n/a | n/a | n/a | NOT RUN: pending MAC_CHECKS section 6 (CI `desktop` job builds it on macos-15) |
| Rattle proof of `remaining_budget` | Rattle + Bazel | tooling | PASS for tooling (tests/rattle.rs 15, lib 3; fake runners); proof NOT RUN: no bazel/toolchain, github.com blocked | n/a | n/a | n/a | NOT RUN: proofs need isolated x86-64 Linux |
| Linux guest boot (examples/linux-lab) | unkernel 0.3.0 (Linux 7.3.8 aarch64, BusyBox) | self-contained offline | PASS on Node 24.24.0, network blocked: 3 boots 297 / 155 / 140 ms to prompt, CHALLENGE echoed, /proc/version + file round trip, poweroff code 0, peak RSS 340.3 MiB; kernel taken from the built file boots in 295 ms; `npm test` 19/19 on Node 24 (17 + 2 skipped on Node 22) | NOT RUN: pending CI offline-demos | NOT RUN: pending CI | NOT RUN: pending CI | NOT RUN: pending CI (macOS Chromium, WebKit) |
| Linux guest single file | forge build --offline | self-contained offline | PASS: 6,564,062 B, entry 232,600 B, kernel gzip 5,029,936 B embedded once as a lazy chunk, 0 runtime URLs | n/a | n/a | n/a | n/a |
| Apple / OpenBSD / other guest kernels | n/a | n/a | NOT IMPLEMENTED: no runtime obtainable or verifiable (sources returned 403) | n/a | n/a | n/a | n/a |

## Browser suites

| Suite | Chromium | WebKit | Firefox | Reason |
|---|---|---|---|---|
| `tests/browser/forge-ui.mjs` (FORGE_UI_REQUIRE_AXE=1) | NOT RUN | NOT RUN | not in suite | no browser in build env; `node --check` only |
| `tests/browser/smoke.mjs` | NOT RUN | not in suite | not in suite | no browser in build env |
| `tests/browser/workflows.mjs` | NOT RUN | NOT RUN | not in suite | no browser in build env |
| `tests/browser/models.mjs` × models, models-rust, models-mixed | NOT RUN | NOT RUN | not in suite | no browser in build env |
| `tests/browser/offline-demos.mjs` | NOT RUN | NOT RUN | NOT RUN (supported via FORGE_OFFLINE_BROWSERS=firefox, not part of the plan) | no browser in build env; `node --check` and `--self-test-corrupt` PASS |

## Rollback

The branch is four commits on top of `main` at `4dc14de` (3fdb110, 327e5f8, 04be42a, 7f7015f, plus any stage 4 commits).

- Before merge: delete or ignore the branch; `main` is untouched.
- After a merge commit: `git revert -m 1 <merge-commit>`.
- After a fast-forward or rebase merge: `git revert --no-edit 4dc14de..<last branch commit>` (reverts newest first), then `cargo build --locked && cargo test --locked`.
- Rebuild every deployed single-html file after reverting: a file built by this branch keeps its own runtime and CSP and does not change.

## Migration notes

Config keys added (all optional; `forge.config.json` uses `deny_unknown_fields`, so a config using them fails to parse on an older forge, which is the rollback signal to remove them):

| Key | Default | Effect |
|---|---|---|
| `build.offline` | `false` | same as `--offline`: fail on runtime URLs, add the strict CSP; needs `--target single-html` |
| `build.offlineAllow` | `[]` | URL prefixes classed `allowed` (never loosens the CSP) |
| `build.budget.maxBytes`, `build.budget.maxGzipBytes` | none | fail a single-html build above either size |

CLI added: `forge inspect` (`--json`, `--allow`), `forge build --offline`, `forge rattle` (doctor/init/check/report). Runtime added: `request.remoteAddress` (read-only), `remainingBudget` in `forge:ai`, `encodeState`/`decodeState`/`migrateState` and draft options in `forge:file`.

`forge:file` envelope compatibility:

- New saves embed `{"$forge":"doc","v":<version>,"data":…}` in `<script id="__FORGE_STATE__">`.
- Files saved before the envelope (raw state) load as version 0, unchanged when the app has no `migrate`.
- A file from a newer app version, or one `migrate` cannot upgrade, opens with the initial state and the reason in `error`; the file itself is not modified.
- After a rollback, an older forge reads an envelope file's whole `{"$forge":…}` object as the state. To carry such documents back, read `embeddedState()` and use its `.data` (or re-save them from the newer build with `saveSelf(data)` directly, which writes raw state).
- Drafts are in `localStorage` under `forge:draft:<name>`; an older build ignores them.
