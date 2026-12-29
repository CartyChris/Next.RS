# Mac checks runbook

For a Mac with Apple Silicon (tested target: M4 Pro, macOS, Node 24, npm 11, cargo 1.97). It runs the checks the Linux build environment could not run (every real browser, the native app) plus the CI list, and ends with a results table to paste back.

Run every block from the repository root unless it says otherwise. Each block stops on the first failing command (`set -e` behaviour is not assumed: read the output). Record each command in the table at the end.

## 1. Checkout and toolchain

```bash
git clone https://github.com/CartyChris/Next.RS next.rs && cd next.rs   # or: cd <existing checkout> && git fetch
git checkout brief/single-file-2026-12
rustup target add wasm32-unknown-unknown
rustup component add rustfmt clippy
node -v && npm -v && cargo -V        # expect v24.x, 11.x, 1.97.x
xcode-select -p                      # Xcode command line tools (Tauri needs them); install: xcode-select --install
```

If the branch only exists as the bundle in the brief folder: `git clone next.rs-brief.bundle next.rs && cd next.rs && git checkout brief/single-file-2026-12`.

## 2. Example dependencies

```bash
npm ci --prefix examples/model-lab --no-audit --no-fund
npm ci --prefix examples/course/variants/rapier --no-audit --no-fund
npm ci --prefix examples/course/variants/babylon --no-audit --no-fund
for e in ui-showcase course ai-harness python-lab ai-studio react jsx three-game ai-chat arena pixel starter native; do
  (cd "examples/$e" && npm ci --no-audit --no-fund) || echo "npm ci FAILED: $e"
done
```

## 3. Browser tools, outside the repo (exactly like CI)

Do not install Playwright into `tests/browser/node_modules`.

```bash
export FORGE_BROWSER_TOOLS="$HOME/.cache/forge-browser-tools"
npm install --prefix "$FORGE_BROWSER_TOOLS" --no-audit --no-fund playwright@1.62.1 axe-core@4.14.0
export NODE_PATH="$FORGE_BROWSER_TOOLS/node_modules"
node "$FORGE_BROWSER_TOOLS/node_modules/playwright/cli.js" install chromium webkit
```

(`--with-deps` is for Linux package managers; macOS needs no system packages.) Keep `NODE_PATH` exported in the shell for sections 4-6.

## 4. CI list

```bash
node packages/forge-ui/scripts/build-types.mjs --check
cargo fmt --check
cargo clippy --locked --all-targets --features e2e -- -D warnings
cargo build --locked
(cd examples/ui-showcase && ../../target/debug/forge check . && npm run typecheck)
cargo test --locked
cargo test --locked --features e2e --test wasm
cargo test --locked --features e2e --test react
for crate in mesh renderer; do
  manifest="examples/model-lab/rust/$crate/Cargo.toml"
  cargo fmt --manifest-path "$manifest" --check
  cargo clippy --locked --manifest-path "$manifest" --all-targets -- -D warnings
  cargo test --locked --manifest-path "$manifest"
done
node --test tests/js/*.test.mjs examples/model-lab/tools/mesh.test.mjs packages/forge-ui/test/*.test.mjs
for e in ui-showcase course ai-harness python-lab ai-studio; do (cd "examples/$e" && node --test test/*.test.mjs) || echo "node tests FAILED: $e"; done
python3 -m venv /tmp/mesh-glb-venv && /tmp/mesh-glb-venv/bin/python -m pip install pygltflib==1.16.5
PATH="/tmp/mesh-glb-venv/bin:$PATH" node --test examples/model-lab/tools/glb.test.mjs
(cd examples/arena && mkdir -p .forge/types && cp ../../src/runtime/js/forge.d.ts .forge/types/ && npx tsc -p .)
```

Forge UI browser suite (Chromium, then WebKit, axe required):

```bash
FORGE_UI_REQUIRE_AXE=1 node tests/browser/forge-ui.mjs
FORGE_UI_REQUIRE_AXE=1 FORGE_UI_BROWSER=webkit node tests/browser/forge-ui.mjs
```

Release build and the remaining browser suites:

```bash
cargo build --locked --release
(cd examples/starter && ../../target/release/forge check . && npx tsc -p . && ../../target/release/forge test .)
node tests/browser/smoke.mjs target/release/forge
node tests/browser/workflows.mjs target/release/forge
```

The six model-template runs, with the same variables `ci.yml` sets (scaffold each template, then run `models.mjs`):

```bash
for template in models models-rust models-mixed; do
  for browser in chromium webkit; do
    project="$(mktemp -d)/$template"
    target/release/forge new "$project" --template "$template"
    npm ci --prefix "$project" --no-audit --no-fund
    target/release/forge check "$project"
    npm run --prefix "$project" typecheck
    FORGE_MODELS_BROWSER="$browser" FORGE_MODELS_TEMPLATE="$template" FORGE_MODELS_EXAMPLE="$project" \
      FORGE_BROWSER_ARTIFACTS="artifacts/$template-$browser" \
      node tests/browser/models.mjs target/release/forge || echo "models FAILED: $template $browser"
  done
done
```

## 5. Offline demos in real browsers

Build the demos fresh (or use the brief folder's `demos/`), then open each from a temp dir over `file://` with all external requests blocked:

```bash
F="$PWD/target/release/forge"; D="$(mktemp -d)/demos"; mkdir -p "$D"
(cd examples/ui-showcase && "$F" build --target single-html --offline && cp dist/index.html "$D/relay.html")
(cd examples/course && "$F" build --target single-html --offline && cp dist/index.html "$D/beacon-course.html")
(cd examples/course && FORGE="$F" node tools/build-variants.mjs --copy "$D")
(cd examples/ai-harness && "$F" build --target single-html --offline && cp dist/index.html "$D/ai-harness.html")
(cd examples/python-lab && "$F" build --target single-html --offline && cp dist/index.html "$D/python-lab.html")
(cd examples/ai-studio && "$F" build --target single-html --offline && cp dist/index.html "$D/ai-studio.html")
for f in "$D"/*.html; do "$F" inspect "$f" --json | grep -o '"classification": *"[^"]*"'; done
node tests/browser/offline-demos.mjs --self-test-corrupt "$D/ai-harness.html"
node tests/browser/offline-demos.mjs "$D" artifacts/offline-demos
```

(`build-variants.mjs` uses `$FORGE`, else `target/debug/forge`, else `forge` on PATH.) Screenshots (1280x800 and 390x844, per engine) land in `artifacts/offline-demos/`. The script prints a PASS/FAIL/SKIP table; paste it back.

Then by hand, in Safari (WebKit as shipped): open each `$D/*.html` by double-click, check it renders, then on `relay.html` press Cmd+S and reopen the saved copy.

Lazy chunk check (by hand): with Wi-Fi off, open `demos/first-human-test.html` from `file://`, open DevTools > Network (or Sources), and click the button. Confirm a `blob:` module for `chunks/heavy` appears only after the click, the page shows or logs `42` (if the vanilla page doesn't display it, check the console), and no "integrity check" error appears. Repeat in Safari and confirm the same (this exercises `crypto.subtle` versus the built-in SHA-256 fallback on `file://`).

## 6. Native app (Tauri, Apple Silicon)

```bash
export PATH="$PWD/target/debug:$PATH"
forge new "$TMPDIR/notes" --template native
cd "$TMPDIR/notes"
npm ci --no-audit --no-fund
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml --no-default-features --lib
npm run desktop:build -- --bundles app
test -x "src-tauri/target/release/bundle/macos/Native Notes.app/Contents/MacOS/forge-native-notes" && echo app ok
file "src-tauri/target/release/bundle/macos/Native Notes.app/Contents/MacOS/forge-native-notes"   # expect arm64
open "src-tauri/target/release/bundle/macos/Native Notes.app"
```

Relaunch check: add a note, quit the app (Cmd+Q), `open` it again, confirm the note is still there. The database is `notes.sqlite3` in the app-local data directory of identifier `com.nextrs.nativenotes` (`~/Library/Application Support/com.nextrs.nativenotes/`).

### Bundle, DMG, signing and notarization (text only; do not run as part of these checks)

- DMG: `npm run desktop:build -- --bundles dmg` writes `src-tauri/target/release/bundle/dmg/*.dmg`.
- Explicit architecture: `npm run desktop:build -- --target aarch64-apple-darwin` (output under `src-tauri/target/aarch64-apple-darwin/release/bundle/`); a universal build needs `rustup target add x86_64-apple-darwin` and `--target universal-apple-darwin`.
- Before shipping, set your own `identifier`, `productName` and `version` in `src-tauri/tauri.conf.json`.
- Signing: needs an Apple Developer ID Application certificate in the keychain; Tauri reads `APPLE_SIGNING_IDENTITY` (or `bundle.macOS.signingIdentity`).
- Notarization: Tauri notarizes after signing when `APPLE_ID`, `APPLE_PASSWORD` (an app-specific password) and `APPLE_TEAM_ID` are set, or `APPLE_API_KEY`/`APPLE_API_ISSUER`/`APPLE_API_KEY_PATH` for an App Store Connect key. Verify with `spctl -a -vv "Native Notes.app"` and `xcrun stapler validate`.
- Unsigned local builds open with right-click, Open (Gatekeeper prompt) the first time.
- Reference: https://v2.tauri.app/distribute/sign/macos/

## 7. Results to paste back

| Command | PASS/FAIL | Notes |
|---|---|---|
| `git checkout brief/single-file-2026-12` | | |
| `rustup target add wasm32-unknown-unknown` | | |
| `npm ci` (all examples, section 2) | | |
| Playwright 1.62.1 + chromium/webkit install | | |
| `build-types.mjs --check` | | |
| `cargo fmt --check` | | |
| `cargo clippy ... -D warnings` | | |
| `cargo build --locked` | | |
| ui-showcase `forge check` + typecheck | | |
| `cargo test --locked` | | |
| `cargo test --features e2e --test wasm` | | |
| `cargo test --features e2e --test react` | | |
| model-lab mesh/renderer fmt, clippy, test | | |
| `node --test tests/js ... forge-ui/test` | | |
| example node tests (5 examples) | | |
| glb.test.mjs (pygltflib venv) | | |
| arena tsc | | |
| forge-ui.mjs chromium (axe) | | |
| forge-ui.mjs webkit (axe) | | |
| `cargo build --locked --release` | | |
| starter check / tsc / forge test | | |
| smoke.mjs | | |
| workflows.mjs | | |
| models chromium | | |
| models webkit | | |
| models-rust chromium | | |
| models-rust webkit | | |
| models-mixed chromium | | |
| models-mixed webkit | | |
| demo builds + inspect (all self-contained-offline) | | |
| offline-demos.mjs --self-test-corrupt | | |
| offline-demos.mjs (paste its table) | | |
| Safari manual open + Relay Cmd+S reopen | | |
| native: npm test + cargo lib tests | | |
| native: `desktop:build -- --bundles app`, arm64 binary | | |
| native: relaunch keeps the note | | |
