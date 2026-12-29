import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { COURSE } from "../app/_course/course.js";
import { createSim, step, setPaused } from "../app/_course/sim.js";
import { createSimplePhysics } from "../app/_course/physics.js";
// Rapier and its backend live in the rapier build variant (variants/rapier, with its
// own package.json), so a default `npm install` never downloads Rapier and a
// `forge new -t course` project has no variants/ folder. The Rapier tests run when
// that variant is installed and skip with a message otherwise.
const variant = new URL("../variants/rapier/", import.meta.url);
const rapierEntry = new URL("node_modules/@dimforge/rapier3d-compat/dist/rapier.mjs", variant);
const backend = new URL("app/physics-rapier.js", variant);
const installed = existsSync(rapierEntry) && existsSync(backend);
const RAPIER = installed ? (await import(rapierEntry.href)).default : null;
const { createRapierPhysics, LAYERS, groups, RAPIER_DT } = installed ? await import(backend.href) : { RAPIER_DT: 1 / 60 };
const skip = installed ? false : "Rapier not installed: run `npm ci` in examples/course/variants/rapier (the variant lives in the Next.RS repo example)";
if (RAPIER) await RAPIER.init();
const open = (extra = {}) => ({
  ...structuredClone(COURSE), nodes: [], beacons: [], spawn: [0, 0, 0], exit: { position: [20, 0, 20], size: [2, 3, 1] }, ...extra,
});
// Scripted input log: [frames, input]. Exercises acceleration, turning, braking.
const LOG = [[40, { right: 1, forward: 0, yaw: 0 }], [30, { right: 0.5, forward: 1, yaw: 0.3 }], [50, { right: -1, forward: 0.2, yaw: 0 }],
  [20, { right: 0, forward: 0, yaw: 0 }], [60, { right: 0, forward: -1, yaw: 1.2 }]];
// Drives into the arena's edge and along it, so contacts are part of the comparison.
const WALL_LOG = [[360, { right: 0, forward: 1, yaw: 0 }], [240, { right: 1, forward: 0, yaw: 0 }], [240, { right: -0.7, forward: -1, yaw: 0.4 }]];
const replay = (physics, scene, log = LOG, from) => {
  let s = physics.create(scene, from);
  const path = [];
  for (const [frames, input] of log) for (let i = 0; i < frames; i++) { s = physics.step(s, input, physics.dt, scene); path.push([s.player.x, s.player.z]); }
  return { state: s, path };
};

test("simple physics adapter is the pure sim", () => {
  const p = createSimplePhysics();
  assert.equal(p.kind, "simple");
  const a = replay(p, COURSE).state;
  let b = createSim(COURSE);
  for (const [frames, input] of LOG) for (let i = 0; i < frames; i++) b = step(b, input, p.dt, COURSE);
  assert.deepEqual(a, b);
});

test("collision layers: player hits walls, crates and beacon sensors; crates never trigger beacons", { skip }, () => {
  assert.equal(groups(LAYERS.player, LAYERS.wall | LAYERS.beacon | LAYERS.crate), (LAYERS.player << 16) | (LAYERS.wall | LAYERS.beacon | LAYERS.crate));
  const scene = open({ beacons: [{ id: "b1", position: [4, 0.6, 0] }] });
  // A long crate keeps the player > PICKUP_RADIUS from the beacon while the crate covers it.
  const physics = createRapierPhysics(RAPIER, { crates: [{ id: "crate-1", position: [2, 0.4, 0], size: [1.6, 0.8, 0.8] }] });
  let s = physics.create(scene);
  for (let i = 0; i < 300 && s.bodies[0].x < 4.2; i++) s = physics.step(s, { right: 1, forward: 0, yaw: 0 }, RAPIER_DT, scene);
  assert.ok(s.bodies[0].x >= 4.2, `crate covers the beacon: ${s.bodies[0].x}`);
  assert.ok(4 - s.player.x > 0.9, `player still out of pickup range: ${s.player.x}`);
  assert.deepEqual(s.collected, [], "the crate inside the sensor does not collect it");
  for (let i = 0; i < 60; i++) s = physics.step(s, { right: 1, forward: 0, yaw: 0 }, RAPIER_DT, scene);
  assert.deepEqual(s.collected, ["b1"], "the player does");
  physics.dispose();
});

test("rigid-body demo: the player pushes a crate, which stops at a wall", { skip }, () => {
  const scene = open({ nodes: [{ id: "wall-a", kind: "wall", position: [6, 1, 0], size: [1, 2, 8], rotationY: 0, material: "wall", collider: true }] });
  const physics = createRapierPhysics(RAPIER, { crates: [{ id: "crate-1", position: [2, 0.4, 0], size: [0.8, 0.8, 0.8] }] });
  let s = physics.create(scene);
  for (let i = 0; i < 240; i++) s = physics.step(s, { right: 1, forward: 0, yaw: 0 }, RAPIER_DT, scene);
  const crate = s.bodies.find((b) => b.id === "crate-1");
  assert.ok(crate.x > 4.5 && crate.x <= 5.5 - 0.4 + 0.02, `crate rests against the wall: ${crate.x}`);
  assert.ok(s.player.x < crate.x - 0.4 - 0.35 + 0.02, "the player stays behind the crate");
  assert.ok(Math.abs(crate.z) < 1e-3, "pushed straight");
  physics.dispose();
});

test("seeded replay: the same input log twice gives identical positions (1e-6)", { skip }, () => {
  const crates = [{ id: "crate-1", position: [3, 0.4, -1], size: [0.8, 0.8, 0.8] }];
  const a = replay(createRapierPhysics(RAPIER, { crates }), COURSE);
  const b = replay(createRapierPhysics(RAPIER, { crates }), COURSE);
  assert.equal(a.path.length, b.path.length);
  for (let i = 0; i < a.path.length; i++) {
    assert.ok(Math.abs(a.path[i][0] - b.path[i][0]) <= 1e-6 && Math.abs(a.path[i][1] - b.path[i][1]) <= 1e-6, `diverged at ${i}`);
  }
  assert.deepEqual(a.state.bodies, b.state.bodies);
});

// Stated tolerances (see docs/GAME.md): open floor 1e-3 m (Rapier is f32, the
// simple sim f64); the hand-designed course 0.05 m; sliding into and along the
// arena edge 0.1 m (measured 0.057 m: Rapier resolves an impact over a few steps,
// the simple sim projects out in one).
for (const [name, scene, tolerance, log] of [["open floor", open(), 1e-3, LOG], ["hand-designed course", COURSE, 0.05, LOG],
  ["hand-designed course, sliding along the edge", COURSE, 0.1, WALL_LOG]]) {
  test(`Rapier vs simple sim, same no-crate input, ${name}: within ${tolerance} m`, { skip }, () => {
    const simple = createSimplePhysics({ dt: RAPIER_DT });
    const rapier = createRapierPhysics(RAPIER);
    const a = replay(simple, scene, log), b = replay(rapier, scene, log);
    let worst = 0;
    for (let i = 0; i < a.path.length; i++) worst = Math.max(worst, Math.hypot(a.path[i][0] - b.path[i][0], a.path[i][1] - b.path[i][1]));
    console.log(`# ${name}: max player path deviation ${worst.toExponential(3)} m over ${a.path.length} steps`);
    assert.ok(worst <= tolerance, `max deviation ${worst}`);
    assert.deepEqual(b.state.collected, a.state.collected, "same beacons collected");
    rapier.dispose();
  });
}

test("Rapier sim: paused ignores input, won stops, resume restores the player", { skip }, () => {
  const physics = createRapierPhysics(RAPIER);
  let s = setPaused(physics.create(COURSE), true);
  const before = s;
  s = physics.step(s, { right: 1, forward: 0, yaw: 0 }, RAPIER_DT, COURSE);
  assert.equal(s, before);
  s = setPaused(s, false);
  for (let i = 0; i < 30; i++) s = physics.step(s, { right: 1, forward: 0, yaw: 0 }, RAPIER_DT, COURSE);
  const saved = structuredClone(s);
  const resumed = physics.create(COURSE, saved);
  assert.ok(Math.abs(resumed.player.x - saved.player.x) < 1e-6 && resumed.tick === saved.tick);
  const next = physics.step(resumed, { right: 1, forward: 0, yaw: 0 }, RAPIER_DT, COURSE);
  assert.ok(next.player.x > saved.player.x);
  assert.throws(() => physics.step(next, {}, 0, COURSE), RangeError);
  physics.dispose();
});
