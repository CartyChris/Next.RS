// CPython in this page: Pyodide 314.0.8, booted in a module worker from bytes embedded in the build.
// Its loader and Emscripten module are bundled in (patched by tools/vendor-pyodide.mjs: no Node
// branches, no URLs, no eval); the wasm, the stdlib zip and the lock file come from data URLs in the
// single file. No Blob URL is made here (WebKit refuses Blob URLs created inside a worker of a
// file:// page) and nothing is fetched from the network.
import * as loader from "./_vendor/pyodide.mjs";
import createPyodideModule from "./_vendor/pyodide.asm.mjs";
import { bootPyodide, type LoadPyodide, type PythonRuntime } from "./_py/core.ts";
import { parseRequest, type WorkerMessage } from "../../../app/_lab/protocol.ts";

const PKG = {
  wasm: new URL("../../../node_modules/pyodide/pyodide.asm.wasm", import.meta.url),
  stdlib: new URL("../../../node_modules/pyodide/python_stdlib.zip", import.meta.url),
  lock: new URL("../../../node_modules/pyodide/pyodide-lock.json", import.meta.url),
};

const post = (message: WorkerMessage) => postMessage(message);
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isLoad = (v: unknown): v is LoadPyodide => typeof v === "function";

async function bytes(url: URL, what: string): Promise<ArrayBuffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not read the embedded ${what} (HTTP ${res.status})`);
  return res.arrayBuffer();
}

async function sha256(data: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function boot(): Promise<PythonRuntime> {
  const start = performance.now();
  const [wasm, stdlib, lock] = await Promise.all([bytes(PKG.wasm, "pyodide.asm.wasm"), bytes(PKG.stdlib, "python_stdlib.zip"), bytes(PKG.lock, "pyodide-lock.json")]);
  const load: unknown = loader.loadPyodide;
  if (!isLoad(load)) throw new Error("the embedded Pyodide loader has no loadPyodide export");
  const py = await bootPyodide(load, {
    createPyodideModule,
    wasmModule: WebAssembly.compile(wasm),
    stdLibBytes: new Uint8Array(stdlib),
    lockFileContents: new TextDecoder().decode(lock),
  });
  post({ type: "ready", interpreter: py.interpreter, version: py.version, wasmBytes: wasm.byteLength, wasmSha256: await sha256(wasm), bootMs: performance.now() - start });
  return py;
}

let runtime: PythonRuntime | null = null;
addEventListener("message", (event: MessageEvent<unknown>) => {
  const request = parseRequest(event.data);
  // A cancel never reaches a busy worker (Python holds the thread); the page terminates it instead.
  // The page sends runs only after "ready".
  if (!request || request.type === "cancel" || !runtime) return;
  post(runtime.run(request, post));
});

// Top-level await: Forge emits this as a module worker (forge:build module workers in single-html).
try {
  runtime = await boot();
} catch (e) {
  post({ type: "fatal", message: `CPython (Pyodide) failed to start: ${errorText(e)}` });
}
