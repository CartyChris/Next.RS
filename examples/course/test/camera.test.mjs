import test from "node:test";
import assert from "node:assert/strict";
import { createCamera, orbit, zoom, follow, cameraPosition, createGestures, PITCH_MIN, PITCH_MAX, DISTANCE_MIN, DISTANCE_MAX } from "../app/_course/camera.js";

test("orbit and zoom clamp pitch and distance", () => {
  const cam = createCamera({ target: [0, 0, 0], yaw: 0, pitch: 0.8, distance: 14 });
  orbit(cam, 0.5, 10);
  assert.equal(cam.pitch, PITCH_MAX);
  orbit(cam, 0, -10);
  assert.equal(cam.pitch, PITCH_MIN);
  assert.equal(cam.yaw, 0.5);
  zoom(cam, 100);
  assert.equal(cam.distance, DISTANCE_MAX);
  zoom(cam, 0.0001);
  assert.equal(cam.distance, DISTANCE_MIN);
  orbit(cam, Number.NaN, Number.NaN);
  assert.ok(Number.isFinite(cam.yaw) && Number.isFinite(cam.pitch));
});

test("camera position sits behind the target along +Z at yaw 0", () => {
  const cam = { target: [1, 0, 2], yaw: 0, pitch: 0, distance: 10 };
  const [x, y, z] = cameraPosition(cam);
  assert.ok(Math.abs(x - 1) < 1e-9 && Math.abs(y) < 1e-9 && Math.abs(z - 12) < 1e-9);
});

test("follow eases the target toward the player", () => {
  const cam = createCamera({ target: [0, 0, 0], yaw: 0, pitch: 0.8, distance: 14 });
  for (let i = 0; i < 600; i++) follow(cam, 5, -5, 1 / 60);
  assert.ok(Math.abs(cam.target[0] - 5) < 1e-3 && Math.abs(cam.target[2] + 5) < 1e-3);
});

test("one-pointer drag orbits; two-pointer pinch zooms", () => {
  const cam = createCamera({ target: [0, 0, 0], yaw: 0, pitch: 0.8, distance: 14 });
  const g = createGestures(cam);
  g.down(1, 100, 100);
  g.move(1, 200, 100);
  assert.ok(cam.yaw < 0, "dragging right swings the camera left");
  const yaw = cam.yaw;
  g.down(2, 300, 100);
  g.move(2, 400, 100); // spread: 100px -> 200px apart
  assert.equal(cam.yaw, yaw, "pinch does not orbit");
  assert.ok(Math.abs(cam.distance - 7) < 1e-9, `${cam.distance}`);
  g.up(2);
  g.up(1);
  assert.equal(g.active, 0);
  g.move(1, 0, 0);
  assert.equal(cam.yaw, yaw);
});

test("gestures accept a camera getter so restarts swap cameras", () => {
  let cam = createCamera({ target: [0, 0, 0], yaw: 0, pitch: 0.8, distance: 14 });
  const g = createGestures(() => cam);
  cam = createCamera({ target: [0, 0, 0], yaw: 1, pitch: 0.8, distance: 14 });
  g.down(1, 0, 0);
  g.move(1, 10, 0);
  assert.ok(cam.yaw < 1);
});
