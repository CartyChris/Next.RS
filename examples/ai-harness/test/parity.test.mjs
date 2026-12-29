// Genuine runtime: onnxruntime-web's own wasm bundle (the module the worker imports) running in
// Node on the same .wasm and .onnx files the worker embeds, with the shared preprocessing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as ort from "onnxruntime-web/wasm";
import { createRouter, ORT_VERSION } from "../app/_harness/router-core.js";

const appDir = new URL("../app/", import.meta.url);
const workerSrc = readFileSync(new URL("router.worker.ts", appDir), "utf8");
const embedded = (ext) => {
  const m = workerSrc.match(new RegExp(`new URL\\("([^"]+\\.${ext})", import\\.meta\\.url\\)`));
  assert.ok(m, `router.worker.ts embeds a .${ext} with new URL()`);
  return new URL(m[1], appDir);
};
const bytes = (url) => {
  const b = readFileSync(url);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
};
const json = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const wasmUrl = embedded("wasm");
const modelUrl = embedded("onnx");
const assets = () => ({
  wasmBinary: bytes(wasmUrl),
  modelBytes: new Uint8Array(bytes(modelUrl)),
  vocab: json("../model/vocab.json"),
  labels: json("../model/labels.json"),
  spec: json("../model/preprocess.json"),
});

test("the worker embeds the non-threaded-path wasm and the trained model", () => {
  assert.match(fileURLToPath(wasmUrl), /onnxruntime-web\/dist\/ort-wasm-simd-threaded\.wasm$/);
  assert.match(fileURLToPath(modelUrl), /model\/model\.onnx$/);
  assert.match(fileURLToPath(import.meta.resolve("onnxruntime-web/wasm")), /dist\/ort\.wasm\.bundle\.min\.mjs$/);
  assert.equal(ort.env.versions.web, ORT_VERSION);
});

test("ONNX Runtime Web matches Python onnxruntime within 1e-5", async () => {
  const router = await createRouter(ort, assets());
  assert.equal(ort.env.wasm.numThreads, 1);
  assert.equal(ort.env.wasm.proxy, false);
  for (const c of json("../model/vectors.json").cases) {
    const r = await router.classify(c.text);
    assert.equal(r.probs.length, c.probs.length);
    r.probs.forEach((p, i) => assert.ok(Math.abs(p - c.probs[i]) <= 1e-5, `${c.text}: ${p} vs ${c.probs[i]}`));
    assert.equal(r.label, c.label);
    assert.ok(r.ms >= 0);
    assert.deepEqual(r.top.map((t) => t.label).slice(0, 1), [c.label]);
  }
  await router.release();
});

test("a corrupted model fails with a readable error", async () => {
  const a = assets();
  const bad = a.modelBytes.slice();
  for (let i = 0; i < 64; i++) bad[i] = 0xff;
  await assert.rejects(createRouter(ort, { ...a, modelBytes: bad }), (e) => {
    assert.ok(e instanceof Error);
    assert.match(e.message, /^Could not load the router model \(10\d{3} bytes\): .+/);
    return true;
  });
  await assert.rejects(createRouter(ort, { ...a, modelBytes: new Uint8Array(0) }), /Could not load the router model \(0 bytes\)/);
});

test("a model that does not fit the vocabulary is rejected", async () => {
  const a = assets();
  await assert.rejects(createRouter(ort, { ...a, vocab: { only: 0 } }), /expects 512 features/);
});
