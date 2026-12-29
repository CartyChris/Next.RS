// CPython (Pyodide) behind python-lab's run protocol: virtual files, bounded output, a JSON result
// and Python line numbers from the traceback. Runtime-agnostic: the worker and the Node tests pass
// in the vendored loadPyodide and the package's bytes (wasm module, stdlib zip, lock file).
import { isJson, type Json, type Output, type PyError, type PyFile, type Result, type RunRequest } from "../../../../app/_lab/protocol.ts";
import { parseTraceback } from "../../../../app/_lab/py-core.ts";

/** The part of Pyodide's API used here, checked once after boot. */
export type Pyodide = {
  version: string;
  runPython(code: string): unknown;
  globals: { get(key: string): unknown; set(key: string, value: unknown): void };
  FS: { mkdirTree(path: string): void; writeFile(path: string, data: string): void };
  setStdout(options: { write(buffer: Uint8Array): number }): void;
  setStderr(options: { write(buffer: Uint8Array): number }): void;
};
/** What the vendored loader (tools/vendor-pyodide.mjs) needs instead of URLs. */
export type BootFiles = {
  createPyodideModule: unknown;
  wasmModule: WebAssembly.Module | Promise<WebAssembly.Module>;
  stdLibBytes: Uint8Array;
  lockFileContents: string;
};
export type LoadPyodide = (options: BootFiles & { indexURL: string }) => Promise<unknown>;
export type Emit = (message: Output) => void;
export type PythonRuntime = { version: string; interpreter: string; run(request: RunRequest, emit: Emit): Result };

const FLUSH_BYTES = 4096;
const fn = (v: unknown, key: string) => typeof Reflect.get(Object(v), key) === "function";

function isPyodide(v: unknown): v is Pyodide {
  if (typeof v !== "object" || v === null || typeof Reflect.get(v, "version") !== "string") return false;
  const globals: unknown = Reflect.get(v, "globals");
  const fs: unknown = Reflect.get(v, "FS");
  return ["runPython", "setStdout", "setStderr"].every((k) => fn(v, k)) && fn(globals, "get") && fn(globals, "set") && fn(fs, "mkdirTree") && fn(fs, "writeFile");
}

const isProxy = (v: unknown): v is { destroy(): void } => ((typeof v === "object" && v !== null) || typeof v === "function") && fn(v, "destroy");

function isPythonError(e: unknown): e is Error & { type: string } {
  return e instanceof Error && e.name === "PythonError" && typeof Reflect.get(e, "type") === "string";
}

const errorOf = (e: unknown): PyError =>
  isPythonError(e) ? parseTraceback(e.message) : { type: "InternalError", message: e instanceof Error ? e.message : String(e), line: null };

const moduleName = (file: PyFile): string | null => /^\/lab\/([A-Za-z_][A-Za-z0-9_]*)\.py$/.exec(file.path)?.[1] ?? null;

/** Output sink for one run: chunks at newlines or every 4 KB, at most `limit` bytes in total. */
function sink(id: number, limit: number, emit: Emit) {
  let bytes = 0;
  let truncated = false;
  const pending = { stdout: [] as number[], stderr: [] as number[] };
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const flush = (kind: "stdout" | "stderr", end: boolean) => {
    const text = decoders[kind].decode(new Uint8Array(pending[kind]), { stream: !end });
    pending[kind] = [];
    if (text) emit({ type: kind, id, text });
  };
  return {
    get bytes() { return bytes; },
    get truncated() { return truncated; },
    write(kind: "stdout" | "stderr", data: Uint8Array) {
      for (const b of data) {
        if (bytes >= limit) { truncated = true; break; }
        bytes++;
        pending[kind].push(b);
        if (b === 10 || pending[kind].length >= FLUSH_BYTES) flush(kind, false);
      }
    },
    close() {
      flush("stdout", true);
      flush("stderr", true);
      if (truncated) emit({ type: "stderr", id, text: `\n[output truncated at ${limit} bytes]\n` });
    },
  };
}

export async function bootPyodide(load: LoadPyodide, files: BootFiles, where = "WASM, in this page"): Promise<PythonRuntime> {
  const loaded: unknown = await load({ ...files, indexURL: "embedded/" });
  if (!isPyodide(loaded)) throw new Error("loadPyodide did not return the expected Pyodide API");
  const py: Pyodide = loaded;
  let out: ReturnType<typeof sink> | null = null;
  py.setStdout({ write: (b) => { out?.write("stdout", b); return b.length; } });
  py.setStderr({ write: (b) => { out?.write("stderr", b); return b.length; } });
  const version = String(py.runPython("import sys\nif '/lab' not in sys.path:\n    sys.path.append('/lab')\nsys.version"));
  const interpreter = `CPython ${version.split(" ")[0]} (Pyodide ${py.version}, ${where})`;

  function run(request: RunRequest, emit: Emit): Result {
    const start = performance.now();
    const o = sink(request.id, request.maxOutputBytes, emit);
    out = o;
    let ok = true;
    let value: Json = null;
    let error: PyError | undefined;
    try {
      const modules: string[] = [];
      for (const file of request.files) {
        py.FS.mkdirTree(file.path.slice(0, file.path.lastIndexOf("/")));
        py.FS.writeFile(file.path, file.text);
        const name = moduleName(file);
        if (name) modules.push(name);
      }
      // Fresh `result`, rewritten modules re-imported (CPython caches directory listings too).
      py.runPython(`import importlib\nfor _m in ${JSON.stringify(modules)}:\n    sys.modules.pop(_m, None)\nimportlib.invalidate_caches()\nglobals().pop('result', None)`);
      let last: unknown;
      try {
        last = py.runPython(request.code); // own call: user line numbers start at 1
      } catch (e) {
        ok = false;
        error = errorOf(e);
        if (isPythonError(e)) o.write("stderr", new TextEncoder().encode(e.message));
      }
      if (ok) {
        // `result` if the code set it, else the value of its last expression (as repr if not JSON).
        py.globals.set("_lab_last", last);
        if (isProxy(last)) last.destroy();
        try {
          py.runPython("import json as _lab_json\nif 'result' in globals():\n    _lab_out = _lab_json.dumps(result)\nelse:\n    try:\n        _lab_out = _lab_json.dumps(_lab_last)\n    except (TypeError, ValueError):\n        _lab_out = _lab_json.dumps(repr(_lab_last))");
          const parsed: unknown = JSON.parse(String(py.globals.get("_lab_out")));
          if (!isJson(parsed)) throw new Error("not JSON");
          value = parsed;
        } catch (e) {
          ok = false;
          const why = errorOf(e);
          error = { type: why.type === "InternalError" ? "ValueError" : why.type, message: `result is not JSON-serialisable: ${why.message}`, line: null };
        }
      }
    } catch (e) {
      ok = false;
      error = errorOf(e);
    } finally {
      try { py.runPython("sys.stdout.flush()\nsys.stderr.flush()\nglobals().pop('_lab_last', None)"); } catch { /* reported above */ }
      out = null;
      o.close();
    }
    const result: Result = { type: "result", id: request.id, ok, value, ms: performance.now() - start, outputBytes: o.bytes, truncated: o.truncated };
    if (error) result.error = error;
    return result;
  }

  return { version, interpreter, run };
}
