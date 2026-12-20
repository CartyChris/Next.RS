// Genuine Python in this page: the MicroPython WebAssembly port, booted from bytes embedded in the
// build. The loader module is embedded as text (see tools/vendor-micropython.mjs) and imported from
// a Blob URL; the wasm comes from a data URL in the single file and is handed over as a Blob URL.
import loaderSource from "./_vendor/micropython.mjs.txt";
import { bootPython, type LoadMicroPython, type PythonRuntime } from "./_lab/py-core.ts";
import { parseRequest, type WorkerMessage } from "./_lab/protocol.ts";

const WASM_URL = new URL("../node_modules/@micropython/micropython-webassembly-pyscript/micropython.wasm", import.meta.url);

const post = (message: WorkerMessage) => postMessage(message);
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function sha256(data: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

function isLoader(v: unknown): v is { loadMicroPython: LoadMicroPython } {
  return typeof v === "object" && v !== null && typeof Reflect.get(v, "loadMicroPython") === "function";
}

async function boot(): Promise<PythonRuntime> {
  const start = performance.now();
  const res = await fetch(WASM_URL);
  if (!res.ok) throw new Error(`Could not read the embedded micropython.wasm (HTTP ${res.status})`);
  const wasm = await res.arrayBuffer();
  const wasmUrl = URL.createObjectURL(new Blob([wasm], { type: "application/wasm" }));
  const loaderUrl = URL.createObjectURL(new Blob([loaderSource], { type: "text/javascript" }));
  const loader: unknown = await import(/* @vite-ignore */ loaderUrl);
  URL.revokeObjectURL(loaderUrl);
  if (!isLoader(loader)) throw new Error("the embedded MicroPython loader has no loadMicroPython export");
  const py = await bootPython(loader.loadMicroPython, wasmUrl);
  URL.revokeObjectURL(wasmUrl);
  post({ type: "ready", interpreter: py.interpreter, version: py.version, wasmBytes: wasm.byteLength, wasmSha256: await sha256(wasm), bootMs: performance.now() - start });
  return py;
}

const ready = boot();
ready.catch((e: unknown) => post({ type: "fatal", message: `MicroPython failed to start: ${errorText(e)}` }));

addEventListener("message", async (event: MessageEvent<unknown>) => {
  const request = parseRequest(event.data);
  // A cancel never reaches a busy worker (Python holds the thread); the page terminates it instead.
  if (!request || request.type === "cancel") return;
  let py: PythonRuntime;
  try {
    py = await ready;
  } catch {
    return; // already reported as fatal
  }
  post(py.run(request, post));
});
