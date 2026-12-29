// The patched loader the worker bundles (app/_vendor/micropython.mjs, written by
// tools/vendor-micropython.mjs) booting genuine MicroPython from a compiled WebAssembly.Module, with
// no URL. Own file: each loader instance claims globalThis.Module, so it can't share a process with
// micropython.test.mjs's instance of the package's loader.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadMicroPython } from "../app/_vendor/micropython.mjs";
import { bootPython } from "../app/_lab/py-core.ts";

const vendored = readFileSync(new URL("../app/_vendor/micropython.mjs", import.meta.url), "utf8");
const wasm = readFileSync(new URL("../node_modules/@micropython/micropython-webassembly-pyscript/micropython.wasm", import.meta.url));

test("the vendored loader is bundleable into a classic worker: no import.meta, no dynamic import, no CLI block", () => {
  assert.equal(vendored.includes("import.meta"), false);
  assert.equal(/\bimport\(/.test(vendored), false);
  assert.equal(vendored.includes("pathPassedToNode"), false); // the Node CLI block
  assert.ok(vendored.includes("options?.instantiateWasm&&(Module.instantiateWasm=options.instantiateWasm)"));
});

test("boots MicroPython from a WebAssembly.Module and runs Python", async () => {
  const module = await WebAssembly.compile(wasm);
  const py = await bootPython(loadMicroPython, module, "WASM, in Node");
  assert.match(py.interpreter, /^MicroPython v1\.29\.0-6\S* \(WASM, in Node\)$/);
  const events = [];
  const result = py.run({ type: "run", id: 1, code: "print('hi')\nresult = sum(range(10))", files: [], timeoutMs: 10000, maxOutputBytes: 4096 }, (m) => events.push(m));
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.value, 45);
  assert.equal(events.filter((e) => e.type === "stdout").map((e) => e.text).join(""), "hi\n");
});

test("a module that doesn't link rejects instead of hanging", async () => {
  // A valid module with an import MicroPython's loader doesn't provide.
  const bad = await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 2, 10, 1, 1, 120, 4, 110, 111, 112, 101, 0, 0]));
  await assert.rejects(bootPython(loadMicroPython, bad, "WASM, in Node"));
});
