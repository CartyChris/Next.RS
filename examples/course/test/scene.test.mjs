import test from "node:test";
import assert from "node:assert/strict";
import { validateScene, colliderBox } from "../app/_course/scene.js";
import { COURSE } from "../app/_course/course.js";

const clone = (value) => structuredClone(value);

test("the hand-designed course validates", () => {
  assert.deepEqual(validateScene(COURSE), []);
  assert.equal(COURSE.version, 1);
  assert.equal(COURSE.beacons.length, 3);
});

test("rejects non-finite numbers, duplicate ids, empty sizes and out-of-bounds positions", () => {
  const cases = [
    [(s) => { s.nodes[0].position[0] = Number.NaN; }, /position/],
    [(s) => { s.nodes[1].id = s.nodes[0].id; }, /duplicate id/],
    [(s) => { s.beacons[0].id = s.nodes[0].id; }, /duplicate id/],
    [(s) => { s.nodes[0].size[1] = 0; }, /size/],
    [(s) => { s.beacons[0].position[0] = 1e6; }, /bounds/],
    [(s) => { s.spawn = [Infinity, 0, 0]; }, /spawn/],
    [(s) => { s.version = 2; }, /version/],
    [(s) => { s.units = "ft"; }, /units/],
    [(s) => { s.nodes[0].material = "missing"; }, /material/],
    [(s) => { s.nodes[0].id = "Bad Id"; }, /id/],
    [(s) => { s.camera.distance = -1; }, /camera/],
    [(s) => { s.exit.size[0] = -1; }, /exit/],
    [(s) => { const n = s.nodes.find((x) => x.collider); n.rotationY = 0.3; }, /rotationY/],
  ];
  for (const [mutate, pattern] of cases) {
    const scene = clone(COURSE);
    mutate(scene);
    const errors = validateScene(scene);
    assert.ok(errors.some((e) => pattern.test(e)), `${pattern}: ${errors.join("; ")}`);
  }
  assert.ok(validateScene(null).length > 0);
  assert.ok(validateScene({}).length > 0);
});

test("quarter-turn colliders swap their x and z extents", () => {
  const box = colliderBox({ position: [0, 0, 0], size: [4, 1, 2], rotationY: Math.PI / 2 });
  assert.deepEqual(box.map((v) => Math.round(v * 1e9) / 1e9), [-1, -2, 1, 2]);
});
