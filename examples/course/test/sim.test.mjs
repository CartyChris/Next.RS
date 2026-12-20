import test from "node:test";
import assert from "node:assert/strict";
import { COURSE, generateCourse } from "../app/_course/course.js";
import { createSim, step, setPaused, moveVector, PLAYER_RADIUS, MAX_SPEED } from "../app/_course/sim.js";

const DT = 1 / 120;
const run = (scene, state, input, seconds) => {
  for (let i = 0; i < Math.round(seconds / DT); i++) state = step(state, input, DT, scene);
  return state;
};
const box = (id, position, size) => ({ id, kind: "wall", position, size, rotationY: 0, material: "wall", collider: true });
const open = (extra = {}) => ({
  ...structuredClone(COURSE), nodes: [], beacons: [], spawn: [0, 0, 0], exit: { position: [20, 0, 20], size: [2, 3, 1] }, ...extra,
});

test("camera-relative movement: forward at yaw 0 is -Z, right is +X", () => {
  const f = moveVector({ right: 0, forward: 1, yaw: 0 });
  assert.ok(Math.abs(f.x) < 1e-12 && Math.abs(f.z + 1) < 1e-12);
  const r = moveVector({ right: 1, forward: 0, yaw: Math.PI / 2 });
  assert.ok(Math.abs(r.x) < 1e-12 && Math.abs(r.z + 1) < 1e-12, JSON.stringify(r));
  const d = moveVector({ right: 1, forward: 1, yaw: 0 });
  assert.ok(Math.abs(Math.hypot(d.x, d.z) - 1) < 1e-12, "diagonals are normalized");
});

test("acceleration ramps up to the speed cap", () => {
  const scene = open();
  let s = createSim(scene);
  s = step(s, { right: 1, forward: 0, yaw: 0 }, DT, scene);
  assert.ok(s.player.vx > 0 && s.player.vx < MAX_SPEED * 0.5);
  s = run(scene, s, { right: 1, forward: 0, yaw: 0 }, 2);
  assert.ok(Math.abs(s.player.vx - MAX_SPEED) < 1e-6);
  s = run(scene, s, { right: 0, forward: 0, yaw: 0 }, 2);
  assert.equal(s.player.vx, 0, "decelerates to rest");
});

test("walls stop the player and let it slide along them", () => {
  const scene = open({ nodes: [box("wall-a", [2, 1, 0], [1, 2, 20])] });
  let s = createSim(scene);
  s = run(scene, s, { right: 1, forward: 1, yaw: 0 }, 1.5);
  assert.ok(s.player.x <= 1.5 - PLAYER_RADIUS + 1e-6, `penetrated: ${s.player.x}`);
  assert.ok(s.player.x > 1.5 - PLAYER_RADIUS - 0.05, "pressed against the wall");
  assert.ok(s.player.z < -3, `slid along the wall: ${s.player.z}`);
  assert.ok(Math.abs(s.player.vx) < 1e-9, "into-wall velocity removed");
});

test("bounds contain the player", () => {
  const scene = open();
  const s = run(scene, createSim(scene), { right: -1, forward: 0, yaw: 0 }, 10);
  assert.ok(s.player.x >= scene.bounds.min[0] + PLAYER_RADIUS - 1e-9);
});

test("beacons are collected within the pickup radius; the exit opens after three; reaching it wins and stops the timer", () => {
  const scene = open({
    beacons: [{ id: "beacon-1", position: [3, 0.6, 0] }, { id: "beacon-2", position: [6, 0.6, 0] }, { id: "beacon-3", position: [9, 0.6, 0] }],
    exit: { position: [-3, 1.5, 0], size: [2, 3, 1] },
  });
  let s = createSim(scene);
  s = run(scene, s, { right: 1, forward: 0, yaw: 0 }, 0.2);
  assert.deepEqual(s.collected, [], "beacon at 3 m is outside the pickup radius after 0.2 s");
  // Walking through the closed exit does not win.
  let early = run(scene, createSim(scene), { right: -1, forward: 0, yaw: 0 }, 1.5);
  assert.equal(early.won, false);
  s = run(scene, s, { right: 1, forward: 0, yaw: 0 }, 2.8);
  assert.deepEqual(s.collected, ["beacon-1", "beacon-2", "beacon-3"]);
  assert.equal(s.exitOpen, true);
  s = run(scene, s, { right: -1, forward: 0, yaw: 0 }, 4);
  assert.equal(s.won, true);
  const t = s.time;
  s = run(scene, s, { right: 1, forward: 0, yaw: 0 }, 1);
  assert.equal(s.time, t, "timer stops on win");
  assert.equal(s.player.vx, 0, "won state ignores input");
});

test("paused state ignores input and time", () => {
  const scene = COURSE;
  let s = run(scene, createSim(scene), { right: 1, forward: 1, yaw: 0.3 }, 0.5);
  const before = JSON.stringify(s);
  s = setPaused(s, true);
  const paused = JSON.stringify(s);
  s = run(scene, s, { right: -1, forward: -1, yaw: 2 }, 3);
  assert.equal(JSON.stringify(s), paused);
  s = setPaused(s, false);
  assert.equal(JSON.stringify(s), before);
});

test("same seed and input log give identical final state", () => {
  const log = [];
  for (let i = 0; i < 2400; i++) {
    const phase = Math.floor(i / 300);
    log.push({ right: [1, 0, -1, 0, 1, -1, 0, 1][phase], forward: [0, 1, 0, -1, 1, 1, -1, 0.5][phase], yaw: Math.sin(i / 200) });
  }
  const replay = (seed) => {
    const scene = generateCourse(seed);
    let s = createSim(scene);
    for (const input of log) s = step(s, input, DT, scene);
    return JSON.stringify(s);
  };
  assert.equal(replay(7), replay(7));
  assert.notEqual(replay(7), replay(8));
  const final = JSON.parse(replay(7));
  assert.ok(final.time > 19 && final.tick === 2400);
});

test("step rejects invalid dt and sanitizes hostile input", () => {
  const scene = open();
  const s = createSim(scene);
  assert.throws(() => step(s, { right: 0, forward: 0, yaw: 0 }, -1, scene), RangeError);
  const next = step(s, { right: Number.NaN, forward: 99, yaw: Infinity }, DT, scene);
  assert.ok(Number.isFinite(next.player.x) && Number.isFinite(next.player.z));
});
