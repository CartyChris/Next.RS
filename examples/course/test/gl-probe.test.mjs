import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { probedFactories } from "../app/_course/gl-probe.js";

// The real forge:game createRenderer, as in runner.test.mjs (skipped outside the Next.RS repository).
const GAME = new URL("../../../src/runtime/js/game.js", import.meta.url);
const skip = existsSync(GAME) ? false : "forge:game source is only available in the Next.RS repository";

// A document whose probe canvases answer getContext("webgl2") with `gl` (null: no WebGL2, as in
// headless Firefox without a GPU).
function fakeDoc(gl) {
  const asked = [];
  return {
    asked,
    createElement(tag) {
      assert.equal(tag, "canvas");
      return { getContext(kind) { asked.push(kind); return gl; } };
    },
  };
}
const fakeGl = () => {
  const gl = { lost: 0, getExtension: (name) => (name === "WEBGL_lose_context" ? { loseContext: () => { gl.lost++; } } : null) };
  return gl;
};
// Tests that exercise the webgpu factory pass prefer "webgpu": under "auto" createRenderer only tries
// WebGPU when globalThis.navigator.gpu exists, and Node has none.
const fakeRenderer = (backend) => ({ backend, init: async () => {}, dispose() {} });

test("no WebGL2 context: the webgl factory throws before any three renderer exists", { skip }, async () => {
  const { createRenderer } = await import(GAME);
  const doc = fakeDoc(null);
  const made = [];
  const factories = probedFactories({
    doc, gpu: undefined,
    webgpu: () => { made.push("webgpu"); return fakeRenderer("webgpu"); },
    webgl: () => { made.push("webgl"); return fakeRenderer("webgl"); },
  });
  await assert.rejects(createRenderer({ ...factories, prefer: "auto", backendOf: (r) => r.backend }), (e) => {
    assert.ok(e instanceof AggregateError);
    assert.match(e.errors.at(-1).message, /WebGL2 is unavailable/);
    return true;
  });
  assert.deepEqual(made, [], "no renderer was constructed, so none is disposed half-initialized");
  assert.deepEqual(doc.asked, ["webgl2"]);
});

test("WebGL2 context available: the webgl factory builds the renderer and frees the probe context", { skip }, async () => {
  const { createRenderer } = await import(GAME);
  const gl = fakeGl();
  const made = [];
  const factories = probedFactories({
    doc: fakeDoc(gl), gpu: undefined,
    webgpu: () => { made.push("webgpu"); return fakeRenderer("webgpu"); },
    webgl: () => { made.push("webgl"); return fakeRenderer("webgl"); },
  });
  const r = await createRenderer({ ...factories, prefer: "auto", backendOf: (x) => x.backend });
  assert.equal(r.backend, "webgl");
  assert.deepEqual(made, ["webgl"]);
  assert.equal(gl.lost, 1);
});

test("navigator.gpu without an adapter: the webgpu factory throws first, then WebGL2 is used", { skip }, async () => {
  const { createRenderer } = await import(GAME);
  const made = [];
  const factories = probedFactories({
    doc: fakeDoc(fakeGl()), gpu: { requestAdapter: async () => null },
    webgpu: () => { made.push("webgpu"); return fakeRenderer("webgpu"); },
    webgl: () => { made.push("webgl"); return fakeRenderer("webgl"); },
  });
  const r = await createRenderer({ ...factories, prefer: "webgpu", backendOf: (x) => x.backend });
  assert.equal(r.backend, "webgl");
  assert.deepEqual(made, ["webgl"]);
  assert.match(r.fallbackReason, /WebGPU initialization failed: no WebGPU adapter/);
});

test("navigator.gpu with an adapter: the webgpu factory builds the renderer", { skip }, async () => {
  const { createRenderer } = await import(GAME);
  const made = [];
  const factories = probedFactories({
    doc: fakeDoc(null), gpu: { requestAdapter: async () => ({}) },
    webgpu: () => { made.push("webgpu"); return fakeRenderer("webgpu"); },
    webgl: () => { made.push("webgl"); return fakeRenderer("webgl"); },
  });
  const r = await createRenderer({ ...factories, prefer: "webgpu", backendOf: (x) => x.backend });
  assert.equal(r.backend, "webgpu");
  assert.deepEqual(made, ["webgpu"]);
});
