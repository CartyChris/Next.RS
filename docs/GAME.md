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

**Offline note.** `three/webgpu` has a shadertoy link in a comment inside a WGSL string. The example allows it with `build.offlineAllow`, and `forge inspect` still lists it as a runtime URL even though nothing fetches it.
