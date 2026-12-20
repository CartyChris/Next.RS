// Pyodide (opt-in profile, evaluated, not shipped in the page): boots in Node from the local
// package files with fetch disabled, and lists exactly what a no-package boot reads. See
// README.md "Pyodide" for why the single-html page does not embed it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../node_modules/pyodide/", import.meta.url));
const BOOT_FILES = ["pyodide.mjs", "pyodide.asm.mjs", "pyodide.asm.wasm", "python_stdlib.zip", "pyodide-lock.json"];

test("Pyodide 314.0.8 boots from local files with no network and runs CPython 3.14", { timeout: 60000 }, async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { throw new Error(`network fetch attempted: ${url}`); };
  try {
    const { loadPyodide, version } = await import("pyodide");
    assert.equal(version, "314.0.8");
    const py = await loadPyodide({ indexURL: dir });
    assert.match(py.runPython("import sys; sys.version"), /^3\.14\./);
    assert.equal(py.runPython("import json; json.dumps(sorted({3, 1, 2}))"), "[1, 2, 3]");
  } finally {
    globalThis.fetch = realFetch;
  }
  const sizes = Object.fromEntries(BOOT_FILES.map((f) => [f, statSync(dir + f).size]));
  const total = Object.values(sizes).reduce((a, b) => a + b, 0);
  assert.ok(total > 10_000_000, `boot files total ${total} bytes`);
});
