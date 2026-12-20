import test from "node:test";
import assert from "node:assert/strict";
import { COURSE } from "../app/_course/course.js";
import { createSim } from "../app/_course/sim.js";
import { createCamera } from "../app/_course/camera.js";
import { createRendererHost } from "../app/_course/renderers.js";
import { createIsoRenderer, projectIso, sortByDepth } from "../app/_course/render-iso.js";

// A fake DOM registry: counts live listeners on every fake element.
function fakeDom() {
  const live = new Map();
  const listeners = () => [...live.values()].reduce((n, set) => n + set.size, 0);
  const element = (tag) => {
    const own = new Set();
    const el = {
      tagName: tag, parent: null, children: [], width: 300, height: 150, clientWidth: 300, clientHeight: 150, style: {},
      addEventListener(type, fn) { own.add(fn); },
      removeEventListener(type, fn) { own.delete(fn); },
      append(child) { child.parent = el; el.children.push(child); },
      remove() { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1); el.parent = null; },
      getContext: (kind) => (kind === "2d" ? fakeContext() : null),
    };
    live.set(el, own);
    return el;
  };
  return { element, listeners };
}
function fakeContext() {
  const calls = [];
  return new Proxy({ calls }, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === "createRadialGradient" || key === "createLinearGradient") return () => ({ addColorStop() {} });
      return (...args) => { calls.push(key); return undefined; };
    },
    set(target, key, value) { target[key] = value; return true; },
  });
}

function fakeThree(dom, { fail = false } = {}) {
  const state = { mounted: 0, disposed: 0 };
  const factory = () => ({
    backend: null, fallbackReason: null,
    async mount(canvas) {
      if (fail) throw new Error("no GPU adapter");
      state.mounted++;
      this.canvas = canvas;
      this.onLost = () => {};
      canvas.addEventListener("webglcontextlost", this.onLost);
      this.backend = "webgl"; this.fallbackReason = "WebGPU is unavailable";
    },
    render() {}, resize() {},
    dispose() { state.disposed++; this.canvas.removeEventListener("webglcontextlost", this.onLost); },
  });
  return { factory, state };
}

test("live switching keeps the camera object, frees listeners and canvases", async () => {
  const dom = fakeDom();
  const stage = dom.element("div");
  const three = fakeThree(dom);
  const host = createRendererHost({ stage, makeCanvas: () => dom.element("canvas"), factories: { three: three.factory, canvas2d: createIsoRenderer } });
  const camera = createCamera(COURSE.camera);
  const sim = createSim(COURSE);
  const baseline = dom.listeners();
  for (const kind of ["three", "canvas2d", "three", "canvas2d"]) {
    const active = await host.use(kind, COURSE);
    assert.equal(active.kind, kind);
    host.render(sim, camera, 0.5);
    assert.equal(stage.children.length, 1, "exactly one canvas mounted");
  }
  assert.equal(three.state.mounted, 2);
  assert.equal(three.state.disposed, 2);
  assert.equal(host.active.backend, "canvas2d");
  assert.equal(dom.listeners() - baseline, 2, "only the live Canvas2D renderer's contextlost/contextrestored listeners remain");
  host.dispose();
  assert.equal(dom.listeners(), baseline);
  assert.equal(stage.children.length, 0);
  assert.deepEqual(camera, createCamera(COURSE.camera), "renderers never mutate the shared camera");
});

test("a failing three.js renderer falls back to Canvas2D and reports why", async () => {
  const dom = fakeDom();
  const stage = dom.element("div");
  const three = fakeThree(dom, { fail: true });
  const host = createRendererHost({ stage, makeCanvas: () => dom.element("canvas"), factories: { three: three.factory, canvas2d: createIsoRenderer } });
  const active = await host.use("three", COURSE);
  assert.equal(active.kind, "canvas2d");
  assert.equal(active.backend, "canvas2d");
  assert.match(active.fallbackReason, /no GPU adapter/);
  assert.equal(stage.children.length, 1);
  host.dispose();
});

test("an out-of-date switch is disposed instead of mounted", async () => {
  const dom = fakeDom();
  const stage = dom.element("div");
  const three = fakeThree(dom);
  const host = createRendererHost({ stage, makeCanvas: () => dom.element("canvas"), factories: { three: three.factory, canvas2d: createIsoRenderer } });
  const first = host.use("three", COURSE);
  const second = host.use("canvas2d", COURSE);
  await Promise.all([first, second]);
  assert.equal(host.active.kind, "canvas2d");
  assert.equal(three.state.disposed, three.state.mounted);
  assert.equal(stage.children.length, 1);
  host.dispose();
});

test("Canvas2D iso renderer draws depth-sorted boxes", () => {
  const dom = fakeDom();
  const canvas = dom.element("canvas");
  const r = createIsoRenderer();
  r.mount(canvas, COURSE);
  r.resize(300, 150, 1);
  r.render(createSim(COURSE), createCamera(COURSE.camera), 0);
  assert.equal(r.backend, "canvas2d");
  r.dispose();
  const near = projectIso([0, 0, 5], { yaw: 0, pitch: 0.8, distance: 14, target: [0, 0, 0] }, 300, 150);
  const far = projectIso([0, 0, -5], { yaw: 0, pitch: 0.8, distance: 14, target: [0, 0, 0] }, 300, 150);
  assert.ok(near.depth > far.depth && near.y > far.y, "nearer points are lower on screen and drawn later");
  const sorted = sortByDepth([{ id: "a", depth: 2 }, { id: "b", depth: -1 }, { id: "c", depth: 0 }]);
  assert.deepEqual(sorted.map((x) => x.id), ["b", "c", "a"]);
});
