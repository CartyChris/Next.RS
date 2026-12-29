// MicroPython (WebAssembly) behind the run protocol: virtual files, bounded output, a JSON result
// and Python line numbers from the traceback. Runtime-agnostic: the page's worker and the Node
// tests pass in a `loadMicroPython` and the same micropython.wasm, by URL or as a compiled module.
import { isJson, type Json, type Output, type PyError, type PyFile, type Result, type RunRequest } from "./protocol.ts";

/** The part of @micropython/micropython-webassembly-pyscript's API used here (it ships no types). */
export type MicroPython = {
  runPython(code: string): unknown;
  globals: { get(key: string): unknown };
  FS: { mkdirTree(path: string): void; writeFile(path: string, data: string): void };
};
/** Emscripten's hook (passed through by the vendored loader): instantiate the module yourself. */
export type InstantiateWasm = (imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance) => void) => object;
export type LoadOptions = {
  url?: string; instantiateWasm?: InstantiateWasm; heapsize?: number; linebuffer: false;
  stdout: (b: Uint8Array) => void; stderr: (b: Uint8Array) => void;
};
export type LoadMicroPython = (options: LoadOptions) => Promise<MicroPython>;
export type Emit = (message: Output) => void;
export type PythonRuntime = { version: string; interpreter: string; run(request: RunRequest, emit: Emit): Result };

const FLUSH_BYTES = 4096;
const VERSION = /MicroPython (v[^\s;,]+)/;

/** `Traceback …\n  File "<stdin>", line 3, in <module>\nValueError: boom` → type, message, line of the last frame. */
export function parseTraceback(text: string): PyError {
  const lines = text.replace(/\s+$/, "").split("\n");
  let line: number | null = null;
  let last = -1;
  lines.forEach((l, i) => {
    const m = /^\s+File "[^"]*", line (\d+)/.exec(l);
    if (m) { line = Number(m[1]); last = i; }
  });
  const tail = lines.slice(last + 1).filter((l) => !/^\s/.test(l) && l !== "Traceback (most recent call last):").join("\n");
  const colon = tail.indexOf(":");
  const type = (colon < 0 ? tail : tail.slice(0, colon)).trim() || "Error";
  const message = colon < 0 ? "" : tail.slice(colon + 1).trim();
  return { type, message, line };
}

function isPythonError(e: unknown): e is Error & { type: string } {
  return e instanceof Error && e.name === "PythonError" && typeof Reflect.get(e, "type") === "string";
}

const errorOf = (e: unknown): PyError =>
  isPythonError(e) ? parseTraceback(e.message) : { type: "InternalError", message: e instanceof Error ? e.message : String(e), line: null };

const moduleName = (file: PyFile): string | null => {
  const m = /^\/lab\/([A-Za-z_][A-Za-z0-9_]*)\.py$/.exec(file.path);
  return m ? m[1] : null;
};

/** Output sink for one run: chunks at newlines or every 4 KB, at most `limit` bytes in total. */
class Sink {
  private bytes = 0;
  private pending: Record<"stdout" | "stderr", number[]> = { stdout: [], stderr: [] };
  private decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  truncated = false;
  readonly id: number;
  readonly limit: number;
  readonly emit: Emit;
  constructor(id: number, limit: number, emit: Emit) {
    this.id = id;
    this.limit = limit;
    this.emit = emit;
  }
  get outputBytes() { return this.bytes; }

  write(kind: "stdout" | "stderr", data: Uint8Array) {
    for (const b of data) {
      if (this.bytes >= this.limit) { this.truncated = true; break; }
      this.bytes++;
      this.pending[kind].push(b);
      if (b === 10 || this.pending[kind].length >= FLUSH_BYTES) this.flush(kind, false);
    }
  }

  flush(kind: "stdout" | "stderr", end: boolean) {
    const text = this.decoders[kind].decode(new Uint8Array(this.pending[kind]), { stream: !end });
    this.pending[kind] = [];
    if (text) this.emit({ type: kind, id: this.id, text });
  }

  close() {
    this.flush("stdout", true);
    this.flush("stderr", true);
    if (this.truncated) this.emit({ type: "stderr", id: this.id, text: `\n[output truncated at ${this.limit} bytes]\n` });
  }
}

export async function bootPython(load: LoadMicroPython, wasm: string | WebAssembly.Module, where = "WASM, in this page"): Promise<PythonRuntime> {
  let sink: Sink | null = null;
  // Synchronous instantiation: a link error throws inside the hook, so the load rejects rather than hangs.
  const source = typeof wasm === "string"
    ? { url: wasm }
    : { instantiateWasm: (imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance) => void) => { receive(new WebAssembly.Instance(wasm, imports)); return {}; } };
  const mp = await load({
    ...source,
    linebuffer: false,
    stdout: (b) => sink?.write("stdout", b),
    stderr: (b) => sink?.write("stderr", b),
  });
  mp.runPython("import sys\nif '/lab' not in sys.path:\n    sys.path.append('/lab')\n_lab_version = sys.version");
  const version = String(mp.globals.get("_lab_version"));
  const short = VERSION.exec(version);
  const interpreter = `MicroPython ${short ? short[1] : version} (${where})`;

  function run(request: RunRequest, emit: Emit): Result {
    const start = performance.now();
    const out = new Sink(request.id, request.maxOutputBytes, emit);
    sink = out;
    let ok = true;
    let value: Json = null;
    let error: PyError | undefined;
    try {
      const modules: string[] = [];
      for (const file of request.files) {
        mp.FS.mkdirTree(file.path.slice(0, file.path.lastIndexOf("/")));
        mp.FS.writeFile(file.path, file.text);
        const name = moduleName(file);
        if (name) modules.push(name);
      }
      // Fresh `result`, and rewritten modules re-imported. Separate call: user line numbers start at 1.
      mp.runPython(`for _m in ${JSON.stringify(modules)}:\n    sys.modules.pop(_m, None)\nglobals().pop('result', None)`);
      try {
        mp.runPython(request.code);
      } catch (e) {
        ok = false;
        error = errorOf(e);
        if (isPythonError(e)) out.write("stderr", new TextEncoder().encode(e.message));
      }
      if (ok) {
        try {
          mp.runPython("import json as _lab_json\n_lab_out = _lab_json.dumps(globals().get('result'))");
          const parsed: unknown = JSON.parse(String(mp.globals.get("_lab_out")));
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
      sink = null;
      out.close();
    }
    const result: Result = { type: "result", id: request.id, ok, value, ms: performance.now() - start, outputBytes: out.outputBytes, truncated: out.truncated };
    if (error) result.error = error;
    return result;
  }

  return { version, interpreter, run };
}
