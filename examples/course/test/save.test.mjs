import test from "node:test";
import assert from "node:assert/strict";
import { COURSE } from "../app/_course/course.js";
import { createSim } from "../app/_course/sim.js";
import { SAVE_KEY, SAVE_VERSION, makeSave, readSave, writeSave, clearSave } from "../app/_course/save.js";

function memoryStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: (key, fallback) => (data.has(key) ? structuredClone(data.get(key)) : fallback),
    set: (key, value) => data.set(key, structuredClone(value)),
    remove: (key) => data.delete(key),
  };
}
const camera = { target: [0, 0, 0], yaw: 0.5, pitch: 0.7, distance: 14 };

test("round-trips a v1 save", () => {
  const store = memoryStore();
  assert.deepEqual(readSave(store), { status: "none" });
  const save = makeSave({ seed: 3, sim: createSim(COURSE), camera, renderer: "three" });
  assert.equal(save.v, SAVE_VERSION);
  writeSave(store, save);
  const result = readSave(store);
  assert.equal(result.status, "ok");
  assert.deepEqual(result.save, save);
  clearSave(store);
  assert.equal(store.data.has(SAVE_KEY), false);
});

test("migrates a v0 save", () => {
  const store = memoryStore({ [SAVE_KEY]: { v: 0, seed: 2, state: createSim(COURSE), camera } });
  const result = readSave(store);
  assert.equal(result.status, "ok");
  assert.equal(result.save.v, 1);
  assert.equal(result.save.renderer, "three");
  assert.equal(result.migratedFrom, 0);
  assert.deepEqual(result.save.sim, createSim(COURSE));
});

test("refuses a newer save without touching it", () => {
  const newer = { v: 99, seed: 1 };
  const store = memoryStore({ [SAVE_KEY]: newer });
  const result = readSave(store);
  assert.equal(result.status, "newer");
  assert.match(result.message, /newer/);
  assert.deepEqual(store.data.get(SAVE_KEY), newer);
});

test("corrupt saves give a fresh-start message", () => {
  const sim = createSim(COURSE);
  for (const bad of [
    "not json",
    42,
    { v: 1 },
    { v: 1, seed: 1, sim: { ...sim, time: "x" }, camera, renderer: "three" },
    { v: 1, seed: 1, sim: { ...sim, player: { ...sim.player, x: Number.NaN } }, camera, renderer: "three" },
    { v: 1, seed: 1, sim, camera: { ...camera, distance: 0 }, renderer: "three" },
    { v: 1, seed: 1, sim, camera, renderer: "vulkan" },
    { v: 1, seed: -1, sim, camera, renderer: "three" },
    { v: 1, seed: 1, sim: { ...sim, collected: [1] }, camera, renderer: "three" },
  ]) {
    const result = readSave(memoryStore({ [SAVE_KEY]: bad }));
    assert.equal(result.status, "corrupt", JSON.stringify(bad));
    assert.match(result.message, /fresh/i);
  }
});

test("makeSave validates what it writes", () => {
  assert.throws(() => makeSave({ seed: 1.5, sim: createSim(COURSE), camera, renderer: "three" }), TypeError);
});
