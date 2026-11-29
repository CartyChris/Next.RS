# Native desktop apps

`forge new my-desktop-app --template native` generates a React and TypeScript frontend, a Tauri 2 desktop shell, and a Rust backend with local SQLite storage. The same UI can run in a browser for fast iteration.

## Create, run, and package

Install stable Rust with Cargo, Node.js 22.18 or newer with npm, and put `forge` on your PATH. Tauri uses your platform’s webview and build tools. Follow its prerequisites for Linux, macOS, or Windows. [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)

```sh
forge new my-desktop-app --template native
cd my-desktop-app
npm ci
npm run web:dev
```

Open the loopback URL printed by Forge for live reload and disposable notes. Run the following commands from the generated project directory to use persistent storage and build a distribution bundle.

```sh
npm run desktop:dev
npm run desktop:build
```

The desktop commands build `dist/index.html` using Forge’s `single-html` target and generate platform icons. Tauri embeds `dist/`, including in development. Restart `desktop:dev` after changing frontend files to refresh the embedded build. Turn to `web:dev` for live reload while adjusting the UI. Bundles and installers are written below `src-tauri/target/release/bundle/` by default. Set your own application identifier before shipping and build and verify a bundle on each target desktop OS. [Tauri configuration](https://v2.tauri.app/reference/config/) · [Tauri distribution](https://v2.tauri.app/distribute/)

## Connect React to Rust

| File | Responsibility |
| --- | --- |
| `app/page.tsx` | Client-rendered form and notes list |
| `app/_notes.ts` | Typed bridge to the desktop commands and disposable browser preview |
| `src-tauri/src/main.rs` | Command handlers and app-local database setup |
| `src-tauri/src/lib.rs` | SQLite schema, validation, queries, and tests |
| `src-tauri/build.rs` and `src-tauri/capabilities/notes.json` | IPC permissions for the local `main` window |

The bridge calls `list_notes` and `add_note` over Tauri IPC. Rust validates inputs, generates note IDs, and writes to `notes.sqlite3` in the application’s local data directory. Browser preview uses memory and resets on reload. Add new operations as specific commands, register them in the handler and build manifest, and grant each permission to the window that needs it. Use Forge’s server target with `app/api` routes if you also need a hosted backend for browsers or shared data. [Tauri commands](https://v2.tauri.app/develop/calling-rust/) · [Tauri capabilities](https://v2.tauri.app/security/capabilities/)

The desktop shell loads local assets with a content security policy and exposes only the notes commands to its webview. The browser preview has no native IPC. Keep secrets and privileged operations in Rust and keep untrusted pages and remote scripts outside the window that can invoke them. If you add native plugins or webview permissions, scope them to the operations the app needs. [Tauri content security policy](https://v2.tauri.app/security/csp/)

## Verify the desktop path

```sh
npm run typecheck
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml --no-default-features --lib
npm run desktop:build -- --no-bundle
```

The Rust tests check persistence across connections, concurrent inserts, and rejected input without the webview dependencies. The final command compiles the full shell and embeds the frontend while skipping installer packaging. On a desktop, save a multiline note, reopen the app, and check that the note and line breaks persist. Use `npm run desktop:build` to verify the installer on a supported host.

The initial scaffold was exercised on Debian Trixie x86-64 using the executable extracted from a generated `.deb`. A note saved through its native WebKit window appeared in SQLite and in the window after closing and relaunching. The macOS workflow separately builds the generated `.app` and checks its executable. Run the window and persistence check on each platform you distribute.
