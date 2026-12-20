# Games

## Beacon Course

`forge new my-course -t course` scaffolds an original 3D course game that builds to one offline HTML file. It is the reference for structuring a game so its logic is testable without a browser.

```sh
npm ci                                       # three@0.180.0, pinned exactly
npm test                                     # node --test test/*.test.mjs
forge dev
forge build --target single-html --offline   # dist/index.html
```

**Layout.** Everything under `app/_course/` is plain JS with no DOM or three.js dependency except the renderers:

| Module | Role |
| --- | --- |
| `scene.js` | Scene description v1: `{version, units:"m", up:"+Y", handedness:"right", bounds, camera, lights, materials, nodes, beacons, exit, spawn}`. `validateScene()` returns a list of problems (finite numbers, unique stable ids, sizes > 0, positions inside `bounds`, quarter-turn colliders). |
| `course.js` | The hand-designed course (seed 0) and `generateCourse(seed)` variants from `mulberry32`. `solve(scene)` runs a BFS over a clearance grid from the spawn to each beacon and the exit; every variant is validated and solved before use. |
| `sim.js` | `step(state, input, dt, scene)` is pure and deterministic: acceleration, circle-vs-AABB collision with wall sliding, pickup radius, exit opens after all beacons, win, timer. Paused and won states ignore input and time. |
| `save.js` | `{v:1, seed, sim, camera, renderer}` on `forge:store`. Migrates v0, refuses newer saves without touching them, and turns corrupt data into a fresh start with a message. |
| `camera.js` | Orbit camera state and pointer gestures (drag orbits, pinch zooms). The camera lives in game state, not in a renderer. |
| `renderers.js` | One interface, `{backend, fallbackReason, mount(canvas, scene), render(state, camera, alpha), resize(w, h, dpr), dispose()}`, with live switching. Each switch gets a fresh canvas and disposes the previous renderer and its listeners. |
| `render-three.js` | three.js via `createRenderer` from `forge:game`: WebGPU, then WebGL2. Hemisphere and directional light with soft shadows, fog, emissive pulsing beacons. |
| `render-iso.js` | Canvas2D isometric renderer with depth sorting. It needs no three.js. |
| `runner.js` | Wraps `loop()`: a hidden tab pauses the game, and `start()` always begins a fresh loop, so time spent paused or hidden is never simulated. |

**Controls.** WASD, arrows, the touch joystick or a gamepad move relative to the camera yaw. Drag, Q/E or the right stick orbit, and the wheel or a pinch zooms. Esc, P or the gamepad Start button opens the pause overlay (Resume, Retry, New variant, renderer select). Gameplay input is reset whenever the overlay closes, so keys held under it never move the player. The game autosaves on pause, on `pagehide` and every 5 simulated seconds, and offers "Resume save" at start.

**Renderer fallback.** The default config bundles three.js. When three.js cannot start (no WebGPU and no WebGL2), the host falls back to Canvas2D and the HUD shows the reason. `?renderer=webgl` skips WebGPU. The Canvas2D renderer works on its own: a build where `render-three.js` only throws is about 22 kB instead of about 233 kB.

**Offline note.** `three/webgpu` has a shadertoy link in a comment inside a WGSL string. `forge inspect` and the offline build class it as a reference (a comment in code held in a string), so the default build needs no `build.offlineAllow`.

### Engines and build variants

Forge builds one project root into one file and has no build profiles, so each engine set is its own small project root under `examples/course/variants/` that imports the shared code from `../../../app/_course/`. Its `app/page.js` passes only its engines to `mountCourse(el, { renderers, physics })` (`app/_course/shell.js`). Engine-specific code lives in the variant (`variants/babylon/app/render-babylon.js`, `variants/rapier/app/physics-rapier.js`), and the shared code under `app/_course/` imports no Babylon or Rapier: the Rapier module is passed in from the variant's page. The `babylon` and `rapier` variants each have their own `package.json` and `package-lock.json` pinning only their engines (`@babylonjs/core`/`@babylonjs/loaders` 9.40.0; `@dimforge/rapier3d-compat` 0.21.0 plus `three` 0.180.0), so their bare imports resolve from the variant's own `node_modules` and the default `npm ci` installs only `three`. A build never contains an engine its page does not import. `forge new -t course` scaffolds the default game only; the variants live in the repo example.

| Variant | Build from | Renderers | Physics | Size (offline HTML) |
| --- | --- | --- | --- | --- |
| default | `examples/course` | three.js (WebGPU / WebGL2), Canvas2D | `sim.js` | 247 kB |
| `babylon` | `variants/babylon` | Babylon.js 9.40 (WebGL2), Canvas2D | `sim.js` | 810 kB |
| `rapier` | `variants/rapier` | three.js, Canvas2D | Rapier 0.21 (+ one pushable crate) | 2.1 MB |
| `canvas2d` | `variants/canvas2d` | Canvas2D | `sim.js` | 23 kB |

`node tools/build-variants.mjs [--copy <dir>]` runs `npm ci` in each variant that has a lockfile, then builds all four with `--offline`, runs `forge inspect --json` on each, inflates the compressed script and fails if a file lacks its own engine or contains another one (markers: `cdn.babylonjs.com`, `rawintegrationparameters`, `isWebGPURenderer`). The engine picker in the pause overlay lists only the renderers in the build; a save made with an engine the build lacks resumes on the build's first renderer. Switching renderers keeps the camera, which lives in game state.

**Shared pieces.** `camera.js` exports `FOV_Y` and `lookTarget()` and maps the orbit camera onto Babylon's `ArcRotateCamera` (`arcRotateFor()`: alpha, beta and radius chosen so the eye and look-at point equal the three.js camera's exactly; Babylon runs with `scene.useRightHandedSystem = true`). `pick.js` builds a ray from a canvas pixel (`rayFromPixel()`) and intersects the uncollected beacons' bounding spheres (`pickBeacon()`); a click without a drag picks a beacon, logs it and highlights it. The highlight survives a renderer switch. `glb.js` parses the beacon mesh from `app/assets/beacon.glb`, which `tools/make-beacon-glb.mjs` writes (positions, normals, `COLOR_0`, nodes `beacon-core` and `beacon-ring`). three.js builds its geometry with `glb.js`, so the default build needs no `GLTFLoader`. Babylon loads the same bytes with its glTF loader. Both scale the model with `fitScale(bounds, BEACON_SIZE)` and expose the resulting world size as `renderer.beaconWorldSize`. In single-html builds the bytes are a data URL decoded in place (`bytesFromDataUrl()`), with no fetch.

**Physics interface** (`physics.js`): `{kind, dt, create(scene, from?), step(state, input, dt, scene), dispose()}`. `createSimplePhysics()` wraps the pure `sim.js` at 1/120 s. `createRapierPhysics(RAPIER, {crates})` (`variants/rapier/app/physics-rapier.js`) takes the initialised Rapier module and steps at a fixed 1/60 s with zero gravity on the XZ plane. The player is a dynamic ball whose velocity follows the same acceleration rule as `sim.js`. Walls and the arena edge are fixed cuboids, beacons are sensors sized so pickup happens at the same distance as in `sim.js`, and crates are dynamic boxes. Collision groups set what touches what: the player touches walls, crates and beacons; crates touch walls, the player and other crates, never beacons. `step` returns the same state shape as `sim.js` plus `bodies`. A save resumes the player exactly. Crates come back from the save when it holds them, and otherwise start at their default positions.

Measured by `test/physics.test.mjs` (it loads Rapier from `variants/rapier/node_modules` and skips those tests, with a message, until that variant is installed) with the same input log at 1/60 s: Rapier and `sim.js` player paths differ by at most 2.2e-5 m on an open floor (Rapier is f32; tolerance 1e-3 m), 2.5e-5 m on the hand-designed course (tolerance 0.05 m), and 0.057 m when driving into the arena edge and sliding along it (tolerance 0.1 m). Rapier resolves an impact over a few steps, while `sim.js` projects the player out in one. Two replays of a scripted log with a crate are identical within 1e-6 m.

**Offline note (Babylon).** `@babylonjs/core` holds URL strings for features the variant never uses: the CDN and assets hosts (KTX2 decoder, blue-noise texture), the snippet server, an `fflate` URL, doc links and a `http://x` parse base. `variants/babylon/forge.config.json` lists them in `build.offlineAllow`, so `forge build --offline` passes. `forge inspect variants/babylon/dist/index.html` applies that config's `build.offlineAllow` automatically (it prints which config it used), so it reports `self-contained-offline` too; for a copied file pass the prefixes with `--allow <prefix>`. The offline CSP (`connect-src data: blob:`) blocks those hosts in the browser either way.

### Adding another renderer

A renderer is a factory returning `{backend, fallbackReason, canvas?, mount(canvas, scene), render(state, camera, alpha), resize(width, height, dpr), dispose(), pick(x, y), highlight(id)}`.

1. Create `app/_course/render-<name>.js`. Read only the scene description and `state` (`player`, `collected`, `exitOpen`, `time`, optional `bodies`). Never keep or change the camera: take it in `render()` and place the eye at `cameraPosition(camera)`, looking at `lookTarget(camera)` with a vertical FOV of `FOV_Y`. Convert to the engine's handedness if it is not right-handed and Y-up.
2. `mount()` may be async and must throw if the engine cannot start; the host then falls back to Canvas2D and shows the reason. If the engine replaces the canvas, set `renderer.canvas`.
3. Load shared assets from bytes (`loadBytes(importedUrl)`), not URLs, and scale meshes with `fitScale(bounds, BEACON_SIZE)` so every renderer frames the same world size.
4. Implement `pick(x, y)` with `pickBeacon(rayFromPixel(camera, x, y, width, height), scene, state)` and `highlight(id)` as a visible change to that beacon.
5. `dispose()` frees the GPU context, scene, materials and every listener it added (the renderer tests count listeners).
6. Add a label to `ENGINE_LABELS` in `engines.js` and the kind to `RENDERERS` in `save.js`.
7. Add `variants/<name>/` with `forge.config.json`, a `package.json` + `package-lock.json` pinning only its engine (`npm install --save-exact`), the engine-specific module under its `app/`, and an `app/page.js` that calls `mountCourse()` with `{ <name>: factory, canvas2d: createIsoRenderer }`. Keep Canvas2D as the fallback.
8. Add the variant and a marker string to `tools/build-variants.mjs`. Run `npm test` and `node tools/build-variants.mjs`. If the build fails on runtime URLs, list only unreachable ones in `build.offlineAllow` and say why.
