# Quickstart

Copy-paste commands for each kind of single-file project. Every `forge` subcommand and template below exists in this build (`forge --help`, `forge new --help`). Commands for repo examples run from the repository root unless a `cd` says otherwise.

## 0. Install

```bash
cargo install --git https://github.com/CartyChris/Next.RS   # or, from a checkout: cargo build --release
forge --help                                                # subcommands
forge new --help                                            # templates
```

From a checkout, use `target/release/forge` (or `target/debug/forge`) wherever this page says `forge`. Node.js 22+ and npm are needed for every template except `vanilla` and `pocket`. Rust/WASM projects (`models-rust`, `models-mixed`) also need `rustup target add wasm32-unknown-unknown`.

## 1. App

A new React app:

```bash
forge new my-app -t react
cd my-app && npm install
forge dev                                     # SSR dev server, rebuilds on save
forge build --target single-html --offline    # dist/index.html, strict CSP, no runtime URLs
forge inspect dist/index.html                 # what the file contains, and whether it runs offline
```

`-t starter` gives an application shell on `forge:ui` (sidebar, table, settings form, command palette, a test).

Relay, the `forge:ui` showcase, from the repo:

```bash
cd examples/ui-showcase
npm ci
npm run typecheck && npm test
forge build --target single-html --offline    # one offline HTML file (Ctrl/Cmd+S saves the document into it)
forge inspect dist/index.html --json
```

## 2. Game

```bash
forge new my-course -t course
cd my-course && npm ci                        # three@0.180.0 only
npm test                                      # simulation, saves, renderers, physics: no browser
forge dev
forge build --target single-html --offline
```

Engine variants (Babylon, Rapier, Canvas2D) live in the repo example only:

```bash
cd examples/course && npm ci
node tools/build-variants.mjs                 # default, babylon, rapier, canvas2d: one offline HTML each
```

See [GAME.md](GAME.md). Other game templates: `-t three`, `-t arena`, `-t pixel`.

## 3. AI harness (offline ONNX router)

```bash
forge new my-harness -t ai-harness
cd my-harness && npm ci
npm test                                      # preprocessing, redaction, ORT-web parity
npm run typecheck
npm run build                                 # forge build --target single-html --offline
npm test                                      # again: runs the worker embedded in dist/index.html
forge dev                                     # server build adds the optional connected mode (forge:ai providers)
```

The same project lives in the repo as `examples/ai-harness` (with the Python training tools). The built file is about 7 MB, almost all of it the ONNX Runtime Web wasm binary. Retraining needs Python: see `examples/ai-harness/README.md`.

## 4. Python in the page (MicroPython)

```bash
cd examples/python-lab
npm ci                                        # postinstall vendors the MicroPython loader
npm test
npm run typecheck
npm run build                                 # forge build --target single-html --offline
npm test                                      # again: runs both bundled workers from dist/index.html
```

Pyodide was evaluated and is not embedded (ES-module-only loader vs Forge's classic Blob workers, +13.5 MB): see `examples/python-lab/README.md`.

## 5. AI studio (Effect workflow, LiveKit connected voice)

```bash
cd examples/ai-studio
npm ci
npm test && npm run typecheck
npm run build                                 # offline single HTML: the workflow page only
```

Connected mode (needs a LiveKit server, e.g. `livekit-server --dev`, and a voice agent you run yourself):

```bash
LIVEKIT_API_KEY=devkey LIVEKIT_API_SECRET=secret LIVEKIT_URL=ws://localhost:7880 \
STUDIO_SESSION_TOKEN=$(openssl rand -hex 16) forge dev
```

Open `/voice` and paste the `STUDIO_SESSION_TOKEN` value. Details: `examples/ai-studio/README.md`.

## 6. Native app (Tauri)

```bash
forge new notes -t native && cd notes          # or, in the repo: cd examples/native
npm ci
npm run web:dev                               # loopback browser preview with live reload
npm run desktop:dev                           # build the frontend and launch the desktop app
npm run typecheck && npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml --no-default-features --lib
npm run desktop:build -- --no-bundle          # compile the desktop app only
npm run desktop:build                         # installers for the current OS
```

Needs stable Rust and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS. See [NATIVE.md](NATIVE.md) and, for a Mac release `.app`, [MAC_CHECKS.md](MAC_CHECKS.md).

## 7. Guest operating systems: Linux

A real Linux 7.3 kernel (aarch64, unkernel 0.3.0, BusyBox shell) booted from one offline HTML file. Details: [LINUX.md](LINUX.md).

```bash
forge new my-linux -t linux        # or: cd examples/linux-lab
cd my-linux
npm ci                             # postinstall runs tools/prepare.mjs (verifies and packs the kernel)
forge linux doctor                 # node 24.20+, unkernel in node_modules, linux.lock.json
forge linux list                   # busybox (embedded), alpine/debian (local image only)
forge linux add busybox --embed    # writes linux.lock.json
npm test                           # Node boot tests skip below Node 24.20
npm run build                      # prepare + forge build --target single-html --offline -> dist/index.html
```

- Node **24.20 or newer** is needed for the Node boot tests (standard JSPI); the page itself needs no Node.
- Browsers, per unkernel's own claim (not verified by Forge): Chrome 137+, Edge 137+, Firefox 153+, Safari 27+ (JSPI). The page runs `checkSupport()` before it boots.
- Licences: the kernel and BusyBox are GPL-2.0. A file you distribute carries GPL-2.0 binaries; the corresponding sources are listed in the project's `SOURCES.md` (see `LICENSES.md`).
- Forge never downloads a kernel or distro image; the payload comes from the project's `node_modules`.

Apple and OpenBSD guests, and other kernels, are **not implemented**: no runtime that boots them in a page could be obtained or verified from the build environment (GitHub release sources and cdn.openbsd.org returned 403).

`forge doctor --feature linux` runs the same Node and unkernel checks as `forge linux doctor`.

## 8. Checking a single file

```bash
forge build --target single-html --offline    # fails on any runtime URL; adds a strict CSP
forge inspect dist/index.html                 # sizes, payloads, duplicates, workers, WASM, URLs, classification
forge inspect dist/index.html --json
forge inspect page.html --allow https://api.example.com/   # extra allowed prefixes (repeatable)
forge check .                                 # routes, Rust/WASM, security scan, no output
forge dev --target single-html                # serve the real single file, rebuilt on save
forge dev --lan                               # open it on your phone: prints a QR code to scan
```

Budgets in `forge.config.json` fail a single-html build that grows past either limit:

```json
{ "build": { "offline": true, "budget": { "maxBytes": 500000, "maxGzipBytes": 200000 } } }
```

`build.offlineAllow` lists URL prefixes allowed in an offline build (never fetched: the CSP still blocks them). Details: [GUIDE.md, Strict offline single-HTML](GUIDE.md#strict-offline-single-html).

Lazy-load code and it stays in the same file, decoded only when first used:

```bash
forge new app -t vanilla && cd app
echo 'export function run() { document.title = "loaded"; }' > app/heavy.js
# in app/page.js mount(): el.querySelector("#inc").onclick = async () => (await import("./heavy.js")).run();
forge build --target single-html --offline   # still one dist/index.html
forge inspect dist/index.html                # Chunks: entry client.<hash>.js, lazy chunks/heavy.<hash>.js
```

`"budget": { "maxEntryBytes": 150000 }` limits the code decoded at start-up. Rolldown's options (`minify`, `sourcemap: "inline"`, `legalComments`, `banner`, `resolve`, `chunks`, `treeshake`, `codeSplitting`, server-only `external`) go under `build`: [GUIDE.md, Rolldown options](GUIDE.md#rolldown-options).

## 9. Environment and proofs

```bash
forge doctor                                  # what each feature needs on this machine, with the exact fix
forge doctor --feature browser                # one feature: core, wasm, react, three, ai-harness, python-lab, course, browser, native, rattle, linux
forge doctor --json
forge rattle doctor                           # can this host run Rattle proofs (arch, AVX2, bazel, toolchain)
forge rattle init                             # scaffold the separate Bazel module (never overwrites)
forge rattle check                            # bazel build when doctor is satisfied; else NOT RUN, exit 3
forge rattle report                           # validate proofs/verdict.json against current inputs
forge docs --read rattle
```

## 10. Browser checks

Browser suites need Playwright 1.62.1 installed outside the repo; the exact steps are in [MAC_CHECKS.md](MAC_CHECKS.md). For the offline demos:

```bash
node tests/browser/offline-demos.mjs <dir with demo .html files> [artifacts dir]
```
