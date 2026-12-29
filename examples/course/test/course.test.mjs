import test from "node:test";
import assert from "node:assert/strict";
import { validateScene } from "../app/_course/scene.js";
import { COURSE, generateCourse, mulberry32, solve } from "../app/_course/course.js";

test("mulberry32 is deterministic and in [0, 1)", () => {
  const a = mulberry32(42), b = mulberry32(42);
  const xs = Array.from({ length: 1000 }, () => a());
  assert.deepEqual(xs, Array.from({ length: 1000 }, () => b()));
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  assert.notEqual(mulberry32(1)(), mulberry32(2)());
});

test("the hand-designed course is solvable", () => {
  const result = solve(COURSE);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.reached.sort(), ["beacon-1", "beacon-2", "beacon-3", "exit"]);
});

test("seeded variants validate, are solvable, deterministic and varied", () => {
  const layouts = new Set();
  for (let seed = 1; seed <= 60; seed++) {
    const scene = generateCourse(seed);
    assert.deepEqual(validateScene(scene), [], `seed ${seed}`);
    assert.equal(solve(scene).ok, true, `seed ${seed}`);
    assert.deepEqual(scene, generateCourse(seed));
    layouts.add(JSON.stringify(scene.nodes.map((n) => n.position)) + JSON.stringify(scene.beacons));
  }
  assert.ok(layouts.size > 50, `only ${layouts.size} distinct layouts`);
  assert.deepEqual(generateCourse(0), COURSE, "seed 0 is the hand-designed course");
});

test("solve reports a sealed-off beacon", () => {
  const scene = structuredClone(COURSE);
  const [x, , z] = scene.beacons[0].position;
  for (const [dx, dz, sx, sz] of [[-1.2, 0, 0.4, 3], [1.2, 0, 0.4, 3], [0, -1.2, 3, 0.4], [0, 1.2, 3, 0.4]]) {
    scene.nodes.push({ id: `seal-${scene.nodes.length}`, kind: "wall", position: [x + dx, 1, z + dz], size: [sx, 2, sz], rotationY: 0, material: "wall", collider: true });
  }
  const result = solve(scene);
  assert.equal(result.ok, false);
  assert.ok(result.unreached.includes("beacon-1"));
});
