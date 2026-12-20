# Beacon Course

An original 3D course game in one HTML file. Light all three beacons, then reach the gate.

```sh
npm ci          # three@0.180.0
npm test        # node --test: scene, course, sim, save, camera, renderers, loop wrapper
forge dev
forge build --target single-html --offline
```

- `app/_course/scene.js`: scene description v1 (metres, +Y up, right-handed) and `validateScene()`.
- `app/_course/course.js`: the hand-designed course (seed 0) and seeded variants (mulberry32), each proved solvable by BFS.
- `app/_course/sim.js`: deterministic fixed-step simulation (acceleration, circle-vs-box sliding, pickups, exit, timer).
- `app/_course/save.js`: versioned save on `forge:store`; migrates v0, refuses newer, starts fresh on corrupt data.
- `app/_course/renderers.js`: one renderer interface with live switching; `render-three.js` (WebGPU, WebGL2 fallback) and `render-iso.js` (Canvas2D isometric, no three.js).
- `app/page.js`: HUD, orbit camera, keyboard/touch/gamepad input, pause overlay, autosave.

If three.js cannot start, the game falls back to the Canvas2D renderer and shows why. Add `?renderer=webgl` to skip WebGPU.
