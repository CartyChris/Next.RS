import test from "node:test";
import assert from "node:assert/strict";
import { COURSE } from "../app/_course/course.js";
import { createSim } from "../app/_course/sim.js";
import { createCamera, cameraPosition, arcRotateFor, arcRotatePosition, lookTarget } from "../app/_course/camera.js";
import { rendererOptions, initialRenderer } from "../app/_course/engines.js";
import { pickBeacon, rayThrough } from "../app/_course/pick.js";
import { createRendererHost } from "../app/_course/renderers.js";
import { createIsoRenderer, projectIso } from "../app/_course/render-iso.js";
import { RENDERERS } from "../app/_course/save.js";

test("the engine picker lists only the renderers in this build", () => {
  assert.deepEqual(rendererOptions({ canvas2d: () => null }).map((o) => o.value), ["canvas2d"]);
  const opts = rendererOptions({ babylon: () => null, canvas2d: () => null });
  assert.deepEqual(opts.map((o) => o.value), ["babylon", "canvas2d"]);
  assert.match(opts[0].label, /Babylon/);
  assert.equal(initialRenderer("three", ["babylon", "canvas2d"]), "babylon", "a save from another build falls back to the first engine");
  assert.equal(initialRenderer("canvas2d", ["babylon", "canvas2d"]), "canvas2d");
  for (const kind of ["three", "babylon", "canvas2d"]) assert.ok(RENDERERS.includes(kind), `saves accept ${kind}`);
});

test("ArcRotateCamera mapping reproduces the three.js camera exactly (right-handed, Y-up)", () => {
  for (const cam of [createCamera(COURSE.camera), { target: [3, 0, -2], yaw: 2.4, pitch: 0.3, distance: 22 }, { target: [-1, 0, 4], yaw: -1.1, pitch: 1.3, distance: 6 }]) {
    const arc = arcRotateFor(cam);
    const p = arcRotatePosition(arc), q = cameraPosition(cam);
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(p[i] - q[i]) < 1e-9, `position ${p} vs ${q}`);
    assert.deepEqual(arc.target, lookTarget(cam));
    assert.ok(arc.beta > 0 && arc.beta < Math.PI);
  }
});

test("shared pick: a ray through a beacon picks it; collected beacons are skipped", () => {
  const sim = createSim(COURSE);
  const b = COURSE.beacons[0];
  const origin = [b.position[0], b.position[1] + 10, b.position[2] + 0.1];
  const hit = pickBeacon({ origin, dir: [0, -1, 0] }, COURSE, sim);
  assert.equal(hit, b.id);
  assert.equal(pickBeacon({ origin, dir: [0, -1, 0] }, COURSE, { ...sim, collected: [b.id] }), null);
  assert.equal(pickBeacon({ origin, dir: [0, 1, 0] }, COURSE, sim), null, "nothing behind the ray");
  const cam = createCamera(COURSE.camera);
  const ray = rayThrough(cam, 0.8, 1.5, 0, 0);
  const eye = cameraPosition(cam), look = lookTarget(cam);
  const toLook = look.map((v, i) => v - eye[i]), len = Math.hypot(...toLook);
  for (let i = 0; i < 3; i++) assert.ok(Math.abs(ray.dir[i] - toLook[i] / len) < 1e-9, "centre ray looks at the target");
});

test("Canvas2D picks a beacon by its projected screen position", () => {
  const r = createIsoRenderer();
  const canvas = { width: 300, height: 150, clientWidth: 300, clientHeight: 150, style: {}, addEventListener() {}, removeEventListener() {}, getContext: () => new Proxy({}, { get: (t, k) => (k in t ? t[k] : () => ({ addColorStop() {} })), set: (t, k, v) => { t[k] = v; return true; } }) };
  r.mount(canvas, COURSE);
  r.resize(300, 150, 1);
  const cam = createCamera(COURSE.camera);
  r.render(createSim(COURSE), cam, 0);
  const b = COURSE.beacons[1];
  const p = projectIso([b.position[0], b.position[1], b.position[2]], cam, 300, 150);
  assert.equal(r.pick(p.x, p.y), b.id);
  assert.equal(r.pick(-50, -50), null);
  r.dispose();
});

test("the host forwards pick and keeps the highlight across a switch", async () => {
  const made = [];
  const fake = (kind) => () => {
    const r = { kind, backend: kind, highlighted: null, async mount() {}, render() {}, resize() {}, dispose() {}, pick: () => "b1", highlight(id) { r.highlighted = id; } };
    made.push(r);
    return r;
  };
  const stage = { append() {} };
  const host = createRendererHost({ stage, makeCanvas: () => ({ remove() {} }), factories: { babylon: fake("babylon"), canvas2d: fake("canvas2d") } });
  await host.use("babylon", COURSE);
  assert.equal(host.pick(10, 10), "b1");
  host.highlight("b1");
  await host.use("canvas2d", COURSE);
  assert.equal(made[1].highlighted, "b1", "the new renderer shows the same highlight");
  host.dispose();
  assert.equal(host.pick(1, 1), null);
});
