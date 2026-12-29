// Checks the offline single-html build itself (run `npm run build` first; skipped without it):
// unpacks the page script (same approach as examples/ai-harness/test/built.test.mjs), checks each
// large payload is embedded exactly once and that `forge inspect` calls the file
// self-contained-offline, then runs both bundled workers, as the classic scripts the page starts,
// in a Node vm sandbox on the bytes embedded in the file.
//
// Simulated, labelled: the worker scope (WorkerGlobalScope is defined, so the bundled MicroPython
// loader takes its browser-worker branch) and Blob URLs. The sandbox's URL.createObjectURL writes the
// blob to a temp file and returns its file:// URL, and records the call: the Python worker must make
// none, since WebKit refuses Blob URLs created inside a worker of a file:// page. Everything else is
// the built code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { inflateRawSync } from "node:zlib";
import vm from "node:vm";

const htmlUrl = new URL("../dist/index.html", import.meta.url);
const skip = existsSync(htmlUrl) ? false : "dist/index.html not built (npm run build)";
const pkg = (p) => readFileSync(new URL(`../node_modules/${p}`, import.meta.url));
const local = (p) => readFileSync(new URL(`../${p}`, import.meta.url));
const json = (p) => JSON.parse(local(p).toString("utf8"));

function pageScript(html) {
  const m = html.match(/const s="([^"]*)",I=\[0,10,13,34,92,60\],b=new Uint8Array\((\d+)\)/);
  if (!m) return html; // not packed
  const [s, len] = [m[1], Number(m[2])];
  const I = [0, 10, 13, 34, 92, 60];
  const b = new Uint8Array(len);
  let a = 0, k = 0, j = 0;
  const p = (g) => { a = ((a << 7) | g) & 16383; if ((k += 7) > 7) b[j++] = a >> (k -= 8); };
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c > 127) { p(I[(c >> 7) - 1]); p(c & 127); } else p(c); }
  return inflateRawSync(b).toString("utf8");
}

/** Every `__forgeWorkerUrl("…")` argument in the page, evaluated to the worker's source. */
function workerSources(js) {
  const out = [];
  for (let at = js.indexOf("__forgeWorkerUrl("); at >= 0; at = js.indexOf("__forgeWorkerUrl(", at + 1)) {
    const start = at + "__forgeWorkerUrl(".length;
    const quote = js[start];
    if (quote !== '"' && quote !== "'" && quote !== "`") continue; // the helper's definition
    let i = start + 1;
    for (; i < js.length; i++) { if (js[i] === "\\") i++; else if (js[i] === quote) break; }
    out.push(vm.runInNewContext(js.slice(start, i + 1)));
  }
  return out;
}

const count = (hay, needle) => { let n = 0; for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++; return n; };
let cache;
const built = () => {
  if (cache) return cache;
  const html = readFileSync(htmlUrl, "utf8");
  const js = pageScript(html);
  const workers = workerSources(js);
  const py = workers.find((w) => w.includes("loadMicroPython"));
  const infer = workers.find((w) => w.includes("infer-ready"));
  return (cache = { html, js, workers, py, infer });
};

function forgeBin() {
  if (process.env.FORGE) return process.env.FORGE;
  const repo = new URL("../../../target/debug/forge", import.meta.url);
  return existsSync(repo) ? repo.pathname : "forge";
}

test("offline build: CSP, two workers, interpreter badge text", { skip }, () => {
  const { html, js, workers, py, infer } = built();
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'/);
  assert.equal(workers.length, 2);
  assert.ok(py, "the MicroPython worker is embedded");
  assert.ok(infer, "the ONNX Runtime worker is embedded");
  assert.ok(py.includes("WASM, in this page"));
  assert.ok(js.includes("Starting MicroPython"));
});

test("offline build: micropython.wasm, the ORT wasm, the model and geometry.py are each embedded exactly once", { skip }, () => {
  const { js } = built();
  const b64 = (buf) => buf.toString("base64");
  assert.equal(count(js, b64(pkg("@micropython/micropython-webassembly-pyscript/micropython.wasm"))), 1, "micropython.wasm");
  assert.equal(count(js, b64(pkg("onnxruntime-web/dist/ort-wasm-simd-threaded.wasm"))), 1, "ort wasm");
  assert.equal(count(js, b64(local("model/model.onnx"))), 1, "model.onnx");
  for (const f of ["geometry", "preprocess", "postprocess"]) assert.equal(count(js, b64(local(`app/python/${f}.py`))), 1, `${f}.py`);
});

test("offline build: forge inspect says self-contained-offline, no runtime URLs", { skip }, () => {
  const report = JSON.parse(execFileSync(forgeBin(), ["inspect", new URL(htmlUrl).pathname, "--json"], { encoding: "utf8", maxBuffer: 64 << 20 }));
  assert.equal(report.classification, "self-contained-offline");
  assert.deepEqual(report.urls.filter((u) => u.class === "runtime"), []);
  assert.equal(report.workers, 2);
  assert.deepEqual(report.duplicates, []);
});

function sandbox(code, tmp) {
  const out = [];
  const listeners = [];
  const blobUrls = [];
  let n = 0;
  // Records its parts synchronously so createObjectURL can write the file at once.
  class SandboxBlob {
    constructor(parts, options = {}) {
      this.parts = parts;
      this.type = options.type ?? "";
    }
  }
  const URLx = class extends URL {
    static createObjectURL(blob) {
      const ext = blob.type === "application/wasm" ? "wasm" : "mjs";
      const file = join(tmp, `blob-${++n}.${ext}`);
      writeFileSync(file, Buffer.concat(blob.parts.map((p) => (typeof p === "string" ? Buffer.from(p) : Buffer.from(p)))));
      blobUrls.push(blob.type);
      return pathToFileURL(file).href;
    }
    static revokeObjectURL() {}
  };
  const g = {
    console, URL: URLx, Blob: SandboxBlob, Response, TextDecoder, TextEncoder, WebAssembly, performance, crypto, setTimeout, clearTimeout,
    queueMicrotask, atob, btoa, WorkerGlobalScope: class WorkerGlobalScope {}, navigator: { hardwareConcurrency: 4, userAgent: "sandbox" }, location: { href: "blob:null/worker" },
    postMessage: (m) => out.push(m),
    addEventListener: (type, f) => { if (type === "message") listeners.push(f); },
    importScripts: () => { throw new Error("importScripts is not available"); },
    fetch: (url, init) => {
      assert.ok(String(url).startsWith("data:"), `worker fetched ${String(url).slice(0, 40)}`);
      return fetch(url, init);
    },
  };
  g.self = g;
  g.globalThis = g;
  vm.createContext(g);
  new vm.Script(code, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInContext(g);
  const until = async (pred) => {
    for (let t = 0; t < 6000; t++) {
      const m = out.find(pred);
      if (m) return m;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out: ${JSON.stringify(out).slice(0, 500)}`);
  };
  return { out, blobUrls, until, send: (data) => { for (const f of listeners) f({ data }); } };
}

test("offline build: the bundled Python worker boots MicroPython from the embedded bytes and runs geometry, preprocess and postprocess", { skip, timeout: 120000 }, async () => {
  const { py, infer } = built();
  const tmp = mkdtempSync(join(tmpdir(), "python-lab-"));
  try {
    const p = sandbox(py, tmp);
    const ready = await p.until((m) => m.type === "ready" || m.type === "fatal");
    assert.equal(ready.type, "ready", ready.message);
    assert.match(ready.interpreter, /^MicroPython v1\.29\.0-6\S* \(WASM, in this page\)$/);
    assert.equal(ready.wasmBytes, 449553);
    assert.deepEqual(p.blobUrls, [], "the Python worker creates no Blob URL (loader bundled in, wasm handed over as a compiled module)");

    const geometry = local("app/python/geometry.py").toString("utf8");
    const run = async (id, code, files = []) => {
      p.send({ type: "run", id, code, files, timeoutMs: 30000, maxOutputBytes: 4096 });
      return p.until((m) => m.type === "result" && m.id === id);
    };
    const a = await run(1, "import geometry\nresult = geometry.build(1, {})", [{ path: "/lab/geometry.py", text: geometry }]);
    const b = await run(2, "import geometry\nresult = geometry.build(2, {})");
    assert.equal(a.ok, true, JSON.stringify(a.error));
    assert.notDeepEqual(a.value.positions, b.value.positions);

    const cases = json("model/vectors.json").cases;
    const files = [
      { path: "/lab/preprocess.py", text: local("app/python/preprocess.py").toString("utf8") },
      { path: "/lab/postprocess.py", text: local("app/python/postprocess.py").toString("utf8") },
      { path: "/lab/vocab.json", text: local("model/vocab.json").toString("utf8") },
      { path: "/lab/preprocess.json", text: local("model/preprocess.json").toString("utf8") },
    ];
    const pre = await run(3, `import json, preprocess\nv = preprocess.load('/lab/vocab.json', '/lab/preprocess.json')\nresult = [preprocess.features(t, v) for t in json.loads(${JSON.stringify(JSON.stringify(cases.map((c) => c.text)))})]`, files);
    assert.equal(pre.ok, true, JSON.stringify(pre.error));

    const o = sandbox(infer, tmp);
    const oReady = await o.until((m) => m.type === "infer-ready" || m.type === "infer-error");
    assert.equal(oReady.type, "infer-ready", oReady.message);
    assert.equal(oReady.modelSha256, json("model/model-manifest.json").artifacts["model.onnx"]);
    const labels = json("model/labels.json");
    for (const [i, c] of cases.entries()) {
      o.send({ type: "infer", id: i, features: pre.value[i] });
      const r = await o.until((m) => (m.type === "probs" || m.type === "infer-error") && m.id === i);
      assert.equal(r.type, "probs", r.message);
      r.probs.forEach((x, k) => assert.ok(Math.abs(x - c.probs[k]) <= 1e-5, `${c.text}: ${x} vs ${c.probs[k]}`));
      const ranked = await run(100 + i, `import postprocess\nresult = postprocess.rank(${JSON.stringify(r.probs)}, ${JSON.stringify(labels)})`);
      assert.equal(ranked.value[0].label, c.label);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
