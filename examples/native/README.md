# Native Notes

Native Notes is a desktop app with a Forge React frontend and a Rust backend. Tauri embeds the frontend and invokes Rust commands to read and write a SQLite database on this device.

## Start developing

Put `forge` on your PATH. Install Node.js 22.18 or newer, stable Rust with Cargo, and the [Tauri prerequisites for your OS](https://v2.tauri.app/start/prerequisites/).

```sh
npm ci
npm run web:dev          # loopback browser preview with live reload
npm run desktop:dev      # build the frontend and launch the desktop app
npm run desktop:build    # build installers for the current desktop OS
```

Run each command from this directory. Use the browser preview to iterate on the UI. Its notes reset on reload. Restart the desktop dev command after changing the frontend to rebuild the HTML embedded by Tauri.

## Check changes

```sh
npm run typecheck
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml --no-default-features --lib
npm run desktop:build -- --no-bundle
```

The Rust library tests run without desktop system libraries. The last command compiles the complete desktop app using your OS webview libraries. To check the desktop path end to end, save a note in the desktop window, close the app, and reopen it to confirm that the note remains.

## Extend the app

Change the UI in `app/`. Add scoped Rust commands in `src-tauri/src/main.rs` and register them there, in `src-tauri/build.rs`, and in `src-tauri/capabilities/notes.json`. Keep database operations in `src-tauri/src/lib.rs`. The database is `notes.sqlite3` in Tauri’s app-local data directory.

Edit the product name, version, and application identifier in `src-tauri/tauri.conf.json`. The identifier selects the local data directory, so set it before shipping. The desktop scripts generate platform icons from `assets/app-icon.svg`. Build and test a bundle on each OS you plan to support.
