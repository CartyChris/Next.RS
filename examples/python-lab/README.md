# Python Lab: real Python in one offline HTML file

Genuine Python runs in a worker inside the page. It is the MicroPython WebAssembly port, embedded in the build, with no network and no build-time Python. The page uses it for two jobs:

- **Geometry.** `app/python/geometry.py` turns a seed into a twisted torus-knot "beacon" mesh made of flat position and index lists. The page validates it (finite numbers, at most 50,000 vertices, triangle indices in range) and draws it with three.js on WebGL2. Without WebGL2 it falls back to a Canvas2D wireframe. Changing the seed runs Python again.
- **AI pre/post-processing.** `app/python/preprocess.py` builds the 512 features for the ai-harness router model (ASCII lowercasing, `[a-z0-9]+` tokens, L2-normalised counts). ONNX Runtime Web runs the model in a second worker, single-threaded wasm loaded from embedded bytes. `app/python/postprocess.py` ranks the labels.

A console runs any Python with a timeout, bounded output (with a truncation marker) and Cancel. The badge shows the interpreter that ran, for example `MicroPython v1.29.0-6.gc763859f35 (WASM, in this page)`.

```bash
npm install          # also runs tools/vendor-micropython.mjs (postinstall)
npm test             # genuine MicroPython + ORT in Node; built-file checks once dist/ exists
npm run typecheck
npm run build        # forge build --target single-html --offline → dist/index.html
npm test             # again: unpacks dist/index.html and runs both bundled workers
```

## How it fits in one file

- `app/py.worker.ts` embeds `micropython.wasm` with `new URL()`, which becomes a data URL in the single file. It reads the bytes, compiles them and hands MicroPython the `WebAssembly.Module`. MicroPython's ES-module loader is bundled into the worker. The worker makes no Blob URL: WebKit refuses Blob URLs created inside a worker of a `file://` page.
- Inline workers are classic scripts, which cannot hold the loader's top-level `await`. So `tools/vendor-micropython.mjs` writes a patched copy to `app/_vendor/micropython.mjs` (gitignored). It drops the Node CLI block (the top-level `await` and the Node built-in imports) and `import.meta`, takes Node's `require` from `process.getBuiltinModule`, and lets `loadMicroPython` pass Emscripten's `instantiateWasm` hook through. Each edit must match exactly once. The loader's one `https://` link is an Emscripten FAQ link inside a warning, which `forge inspect` classes as a reference.
- Protocol (`app/_lab/protocol.ts`, validated on receipt on both sides):
  - Request: `run {id, code, files?, timeoutMs, maxOutputBytes}`.
  - Replies: `stdout`/`stderr` chunks, then `result {id, ok, value (JSON), error?: {type, message, line}}`. `line` is the last traceback frame's line.
  - `files` are written under `/lab/` first, and modules rewritten that way are imported fresh.
  - MicroPython cannot be interrupted here. For `cancel` or a timeout, `app/_lab/host.ts` terminates the worker, starts a new one and reports `Interrupted`. Queued runs then go to the new worker.
- Python returns data by setting `result`.

## Tests (no mocks)

- `test/micropython.test.mjs` boots the package's MicroPython in Node from the same `micropython.wasm`. It checks:
  - two seeds give different, valid meshes (and CPython gives the same mesh);
  - `preprocess.py` features match the JavaScript reference within 1e-6, and ORT on those features matches `vectors.json` within 1e-5;
  - `postprocess.py` ranks the labels;
  - error line numbers and output truncation are correct;
  - an infinite loop in a `worker_threads` Worker is terminated and the worker recreated, and runs work after the restart.
- `test/built.test.mjs` checks `dist/index.html`:
  - micropython.wasm, the ORT wasm, the model and each `.py` file are embedded exactly once;
  - `forge inspect` reports `self-contained-offline`;
  - both bundled workers run in a vm sandbox on the embedded bytes. The sandbox simulates the worker scope, and Blob URLs with temp files; the Python worker must create none.
- `test/vendored-loader.test.mjs` boots the patched loader in Node from a compiled `WebAssembly.Module`.
- `test/pyodide.test.mjs` boots Pyodide in Node from local files with `fetch` disabled.

## Pyodide (evaluated, not in the page)

Pyodide 314.0.8 boots offline in Node from `node_modules/pyodide`. A no-package boot reads five files:

| File | Bytes | gzip -9 |
| --- | --- | --- |
| `pyodide.mjs` | 17,758 | 7,116 |
| `pyodide.asm.mjs` | 1,250,259 | 260,715 |
| `pyodide.asm.wasm` | 9,597,892 | 3,542,444 |
| `python_stdlib.zip` | 2,545,550 | 2,501,761 |
| `pyodide-lock.json` | 119,077 | 26,457 |
| **Total** | **13,530,536** | **≈ 6.3 MB** |

For comparison, MicroPython adds 559,673 bytes (229,204 gzip -9).

The page does not embed Pyodide, for two reasons:

- Both of its scripts are ES modules, so `importScripts` on a Blob URL cannot load them.
- `pyodide.mjs` throws "Classic web workers are not supported" when its `importScripts("data:…")` probe succeeds. Forge's single-html workers are classic Blob workers. Under the offline CSP that probe happens to fail, but relying on that is fragile.

An in-memory boot in a browser-like Node vm worked:

- Setup: a module context with no `process`, fetch served from in-memory bytes, and `lockFileContents`.
- Result: CPython 3.14 booted and ran.
- Problem: a later asynchronous `WebAssembly.Table.set` error in the sandbox left that proof incomplete.

Shipping Pyodide needs a Forge option for module workers in single-html builds (or a main-thread profile) and about 13.5 MB more in the page. The offline build also has no live `pip`.
