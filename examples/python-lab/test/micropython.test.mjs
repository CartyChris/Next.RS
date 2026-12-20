// Genuine runtimes, no mocks: the MicroPython WebAssembly port (the package's own loader on the
// same micropython.wasm that app/py.worker.ts embeds) and ONNX Runtime Web's wasm bundle, in Node.
// The restart test runs py-core in a worker_threads Worker (test/fixtures/py-node-worker.mjs),
// driven by the page's own host (app/_lab/host.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { loadMicroPython } from "@micropython/micropython-webassembly-pyscript";
import * as ort from "onnxruntime-web/wasm";
import { bootPython, parseTraceback } from "../app/_lab/py-core.ts";
import { createHost } from "../app/_lab/host.ts";
import { meshHash, validateMesh } from "../app/_lab/mesh.ts";
import { createClassifier } from "../app/_lab/infer-core.ts";
import { parseRequest, parseWorkerMessage } from "../app/_lab/protocol.ts";
import { vectorize } from "./reference/preprocess.js";

const app = new URL("../app/", import.meta.url);
const text = (p) => readFileSync(new URL(p, app), "utf8");
const json = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const embedded = (worker, ext) => {
  const m = text(worker).match(new RegExp(`new URL\\("([^"]+\\.${ext})", import\\.meta\\.url\\)`));
  assert.ok(m, `${worker} embeds a .${ext} with new URL()`);
  return new URL(m[1], app);
};
const wasmUrl = embedded("py.worker.ts", "wasm");
const wasmPath = fileURLToPath(wasmUrl);
const wasmBytes = readFileSync(wasmUrl);
const wasmSha256 = createHash("sha256").update(wasmBytes).digest("hex");
const file = (path, body) => ({ path, text: body });
const geometryPy = text("python/geometry.py");
const run = (py, code, extra = {}) => {
  const events = [];
  const result = py.run({ type: "run", id: extra.id ?? 1, code, files: extra.files ?? [], timeoutMs: 10000, maxOutputBytes: extra.maxOutputBytes ?? 65536 }, (m) => events.push(m));
  return { result, events, out: events.filter((e) => e.type === "stdout").map((e) => e.text).join(""), err: events.filter((e) => e.type === "stderr").map((e) => e.text).join("") };
};

let booted;
const python = () => (booted ??= bootPython(loadMicroPython, wasmPath, "WASM, in Node"));

test("the worker embeds the package's micropython.wasm (the plain variant, no ulab)", () => {
  assert.match(wasmPath, /node_modules\/@micropython\/micropython-webassembly-pyscript\/micropython\.wasm$/);
  assert.equal(wasmBytes.length, 449553);
});

test("boots genuine MicroPython and reports which interpreter ran", async () => {
  const py = await python();
  assert.match(py.version, /MicroPython v1\.29\.0-6/);
  assert.match(py.interpreter, /^MicroPython v1\.29\.0-6\S* \(WASM, in Node\)$/);
  const { result, out } = run(py, "import sys\nprint(sys.implementation.name)\nresult = {'sum': sum(range(10)), 'pi': 3.25}");
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(out, "micropython\n");
  assert.deepEqual(result.value, { sum: 45, pi: 3.25 });
  assert.equal(parseWorkerMessage(result).type, "result");
});

test("geometry.py: two seeds give different meshes that both validate", async () => {
  const py = await python();
  const files = [file("/lab/geometry.py", geometryPy)];
  const meshes = [7, 8].map((seed, i) => {
    const { result } = run(py, `import geometry\nresult = geometry.build(${seed}, {"tubular": 200, "radial": 16})`, { files, id: 10 + i });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return validateMesh(result.value);
  });
  for (const m of meshes) {
    assert.equal(m.vertices, 201 * 17);
    assert.equal(m.triangles, 200 * 16 * 2);
    assert.equal(m.info.vertices, m.vertices);
  }
  assert.notEqual(meshHash(meshes[0]), meshHash(meshes[1]));
  assert.notDeepEqual(meshes[0].positions, meshes[1].positions);
  // Same seed, same mesh: the generator is deterministic.
  const again = validateMesh(run(py, "import geometry\nresult = geometry.build(7, {'tubular': 200, 'radial': 16})", { files }).result.value);
  assert.equal(meshHash(again), meshHash(meshes[0]));
});

test("geometry.py on MicroPython matches CPython (when python3 is installed)", async (t) => {
  let cpython;
  try {
    cpython = JSON.parse(execFileSync("python3", ["-I", "-B", "-c", "import json,sys; sys.path.insert(0, sys.argv[1]); import geometry; print(json.dumps(geometry.build(7, {'tubular': 60, 'radial': 8})))", fileURLToPath(new URL("python/", app))], { encoding: "utf8" }));
  } catch {
    t.skip("python3 not available");
    return;
  }
  const { result } = run(await python(), "import geometry\nresult = geometry.build(7, {'tubular': 60, 'radial': 8})", { files: [file("/lab/geometry.py", geometryPy)] });
  assert.deepEqual(result.value.indices, cpython.indices);
  result.value.positions.forEach((x, i) => assert.ok(Math.abs(x - cpython.positions[i]) <= 1e-9, `positions[${i}]`));
});

test("mesh validation rejects bad geometry", () => {
  assert.throws(() => validateMesh({ positions: [0, 0, 0, 1, 1, 1, 2, 2, Number.NaN], indices: [0, 1, 2] }), /finite/);
  assert.throws(() => validateMesh({ positions: [0, 0, 0, 1, 1, 1, 2, 2, 2], indices: [0, 1, 3] }), /indices\[2\]/);
  assert.throws(() => validateMesh({ positions: [0, 0, 0, 1, 1, 1, 2, 2, 2], indices: [0, 1] }), /multiple of 3/);
  assert.throws(() => validateMesh({ positions: new Array(3 * 50001).fill(0), indices: [0, 1, 2] }), /over the 50000 limit/);
  assert.throws(() => validateMesh({ positions: [0, 0], indices: [0, 1, 2] }), /multiple of 3/);
});

test("preprocess.py in MicroPython == the JavaScript preprocessing; ORT on its features == vectors.json; postprocess.py ranks", async () => {
  const py = await python();
  const cases = json("../model/vectors.json").cases;
  const vocab = json("../model/vocab.json");
  const labels = json("../model/labels.json");
  const files = [
    file("/lab/preprocess.py", text("python/preprocess.py")),
    file("/lab/postprocess.py", text("python/postprocess.py")),
    file("/lab/vocab.json", JSON.stringify(vocab)),
    file("/lab/preprocess.json", readFileSync(new URL("../model/preprocess.json", import.meta.url), "utf8")),
  ];
  const texts = JSON.stringify(JSON.stringify(cases.map((c) => c.text)));
  const { result } = run(py, `import json, preprocess\nv = preprocess.load('/lab/vocab.json', '/lab/preprocess.json')\nresult = [preprocess.features(t, v) for t in json.loads(${texts})]`, { files });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.value.length, cases.length);

  const modelBytes = new Uint8Array(readFileSync(embedded("infer.worker.ts", "onnx")));
  const ortWasm = readFileSync(embedded("infer.worker.ts", "wasm"));
  const classifier = await createClassifier(ort, ortWasm.buffer.slice(ortWasm.byteOffset, ortWasm.byteOffset + ortWasm.byteLength), modelBytes, labels.length);
  assert.equal(classifier.features, 512);
  for (const [i, c] of cases.entries()) {
    const pyFeatures = result.value[i];
    const jsFeatures = vectorize(c.text, vocab);
    assert.equal(pyFeatures.length, jsFeatures.length);
    pyFeatures.forEach((x, k) => assert.ok(Math.abs(x - jsFeatures[k]) <= 1e-6, `${c.text}: feature ${k} ${x} vs ${jsFeatures[k]}`));
    assert.deepEqual(pyFeatures.flatMap((x, k) => (x ? [k] : [])), c.indices);

    const probs = await classifier.run(Float32Array.from(pyFeatures));
    probs.forEach((p, k) => assert.ok(Math.abs(p - c.probs[k]) <= 1e-5, `${c.text}: prob ${k} ${p} vs ${c.probs[k]}`));

    const ranked = run(py, `import postprocess\nresult = postprocess.rank(${JSON.stringify(probs)}, ${JSON.stringify(labels)})`, { files }).result;
    assert.equal(ranked.ok, true, JSON.stringify(ranked.error));
    assert.equal(ranked.value[0].label, c.label);
    assert.deepEqual(ranked.value.map((r) => r.label), labels.slice().sort((a, b) => probs[labels.indexOf(b)] - probs[labels.indexOf(a)]));
  }
  await classifier.release();
});

test("Python errors carry their type, message and traceback line", async () => {
  const py = await python();
  const { result, err } = run(py, "a = 1\nb = 2\nraise ValueError('boom')\n");
  assert.equal(result.ok, false);
  assert.deepEqual(result.error, { type: "ValueError", message: "boom", line: 3 });
  assert.match(err, /File "<stdin>", line 3/);

  const syntax = run(py, "x = 1\nif x\n    pass\n").result;
  assert.equal(syntax.error.type, "SyntaxError");
  assert.equal(syntax.error.line, 2);

  // Inside a /lab module: the line is the module's (the last frame of the traceback).
  const raiseLine = geometryPy.split("\n").findIndex((l) => l.includes('raise ValueError("tubular and radial')) + 1;
  const inModule = run(py, "import geometry\nresult = geometry.build(1, {'tubular': 1})", { files: [file("/lab/geometry.py", geometryPy)] }).result;
  assert.deepEqual(inModule.error, { type: "ValueError", message: "tubular and radial must be at least 3", line: raiseLine });

  assert.equal(run(py, "result = float('inf')").result.error.type, "ValueError");
  assert.deepEqual(parseTraceback('Traceback (most recent call last):\n  File "<stdin>", line 9, in <module>\nKeyboardInterrupt\n'), { type: "KeyboardInterrupt", message: "", line: 9 });
});

test("output is chunked and bounded with a truncation marker", async () => {
  const py = await python();
  const { result, out, err } = run(py, "for i in range(1000):\n    print('line', i)\nresult = 1", { maxOutputBytes: 100 });
  assert.equal(result.ok, true);
  assert.equal(result.truncated, true);
  assert.equal(result.outputBytes, 100);
  assert.equal(Buffer.byteLength(out), 100);
  assert.ok(out.startsWith("line 0\nline 1\n"));
  assert.match(err, /\[output truncated at 100 bytes\]/);
  const free = run(py, "print('é' * 3, end='')").out;
  assert.equal(free, "ééé");
});

test("protocol validates requests at the worker boundary", () => {
  const ok = { type: "run", id: 1, code: "x", timeoutMs: 100, maxOutputBytes: 10 };
  assert.deepEqual(parseRequest(ok), { ...ok, files: [] });
  assert.equal(parseRequest({ ...ok, files: [{ path: "/etc/passwd", text: "" }] }), null);
  assert.equal(parseRequest({ ...ok, files: [{ path: "/lab/../x.py", text: "" }] }), null);
  assert.equal(parseRequest({ ...ok, timeoutMs: 0 }), null);
  assert.equal(parseRequest({ ...ok, code: 5 }), null);
  assert.deepEqual(parseRequest({ type: "cancel", id: 3 }), { type: "cancel", id: 3 });
  assert.equal(parseWorkerMessage({ type: "result", id: 1, ok: true, value: Number.NaN, ms: 1, outputBytes: 0, truncated: false }), null);
});

test("an infinite loop is interrupted by terminating and recreating the worker; runs work after", { timeout: 60000 }, async () => {
  const spawn = (onMessage, onError) => {
    const w = new Worker(new URL("./fixtures/py-node-worker.mjs", import.meta.url), { workerData: { wasmPath, wasmBytes: wasmBytes.length, wasmSha256 } });
    w.on("message", onMessage);
    w.on("error", (e) => onError(String(e)));
    return { postMessage: (m) => w.postMessage(m), terminate: () => void w.terminate() };
  };
  const restarts = [];
  const host = createHost(spawn, { onRestart: (r) => restarts.push(r) });
  try {
    const ready = await host.ready();
    assert.match(ready.interpreter, /^MicroPython v1\.29\.0-6/);
    assert.equal(ready.wasmSha256, wasmSha256);

    const output = [];
    const loop = host.run("print('spinning')\nwhile True:\n    pass", { timeoutMs: 500, onOutput: (o) => output.push(o.text) });
    const queued = host.run("result = 6 * 7");
    const r = await loop.result;
    assert.equal(r.ok, false);
    assert.equal(r.error.type, "Interrupted");
    assert.match(r.error.message, /timed out after 500 ms/);
    assert.deepEqual(output, ["spinning\n"]);
    const after = await queued.result;
    assert.equal(after.ok, true, JSON.stringify(after.error));
    assert.equal(after.value, 42);

    const spin = host.run("while True:\n    pass", { timeoutMs: 60000 });
    await new Promise((res) => setTimeout(res, 200));
    host.cancel(spin.id);
    const cancelled = await spin.result;
    assert.match(cancelled.error.message, /cancelled/);
    const again = await host.run("import sys\nresult = sys.implementation.name").result;
    assert.equal(again.value, "micropython");
    assert.deepEqual(restarts, ["timeout", "cancel"]);
    assert.equal(host.restarts, 2);
  } finally {
    host.dispose();
  }
});
