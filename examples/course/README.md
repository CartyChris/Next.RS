# Beacon Course

An original 3D course game in one HTML file. Light all three beacons, then reach the gate.

```sh
npm ci          # three@0.180.0 only; the Babylon and Rapier variants install their own engines
npm test        # node --test: scene, course, sim, physics (Rapier tests skip until variants/rapier is installed), save, camera, renderers, engines, GLB, loop wrapper
forge dev
forge build --target single-html --offline
node tools/build-variants.mjs   # npm ci in variants/babylon and variants/rapier, then default, babylon, rapier, canvas2d: one offline HTML each + engine check
```

- `app/_course/scene.js`: scene description v1 (metres, +Y up, right-handed) and `validateScene()`.
- `app/_course/course.js`: the hand-designed course (seed 0) and seeded variants (mulberry32), each proved solvable by BFS.
- `app/_course/sim.js`: deterministic fixed-step simulation (acceleration, circle-vs-box sliding, pickups, exit, timer).
- `app/_course/save.js`: versioned save on `forge:store`; migrates v0, refuses newer, starts fresh on corrupt data.
- `app/_course/renderers.js`: one renderer interface with live switching; `render-three.js` (WebGPU, WebGL2 fallback) and `render-iso.js` (Canvas2D isometric, no three.js).
- `app/_course/shell.js`: `mountCourse(el, { renderers, physics })`: HUD, orbit camera, keyboard/touch/gamepad input, click-to-pick, pause overlay, autosave.
- `app/page.js`: the default build (three.js + Canvas2D, `sim.js`). `variants/babylon`, `variants/rapier` and `variants/canvas2d` are separate build roots with their own engines; see docs/GAME.md, "Engines and build variants".
- `app/_course/physics.js`, `pick.js`, `glb.js`, `engines.js`: physics interface, shared picking, the beacon GLB reader and the engine picker. They import no engine.
- `variants/babylon/app/render-babylon.js` and `variants/rapier/app/physics-rapier.js`: the Babylon renderer and the Rapier physics backend. Each variant has its own `package.json` and `package-lock.json` pinning only its engines (`@babylonjs/core` and `@babylonjs/loaders` 9.40.0; `@dimforge/rapier3d-compat` 0.21.0 and `three` 0.180.0), so a default install never downloads them. `forge new -t course` scaffolds the default game without `variants/`; the variants live in this repo example.
- `tools/make-beacon-glb.mjs` writes `app/assets/beacon.glb`, which both 3D renderers load from embedded bytes.

If three.js cannot start, the game falls back to the Canvas2D renderer and shows why. Add `?renderer=webgl` to skip WebGPU.
