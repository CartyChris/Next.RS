// Checks the offline single-html build of the CPython (Pyodide) profile (run `npm run build` first;
// skipped without it): CSP and `forge inspect`, the embedded payloads, then boots the bundled module
// worker in a Node vm sandbox from the bytes in the file and runs Python through the page protocol.
// Needs `node --experimental-vm-modules` (npm test passes it).
//
// Built code, unchanged: the page's own module-worker helper (it makes the worker's blob modules)
// and every worker module. Simulated, labelled: Blob URLs (the page's become ids the worker may
// import; any the worker makes are recorded and must be none), the worker scope (self is a
// WorkerGlobalScope; importScripts throws, as in a module worker) and the offline CSP: the worker's
// realm refuses code from strings (eval, new Function) but allows WebAssembly, like
// script-src 'wasm-unsafe-eval' without 'unsafe-eval'; fetch serves data: URLs only and records
// anything else as a network attempt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import vm from "node:vm";

const htmlUrl = new URL("../dist/index.html", import.meta.url);
const skip = !existsSync(htmlUrl) ? "dist/index.html not built (npm run build)" : !vm.SourceTextModule ? "needs node --experimental-vm-modules" : false;
const pkg = (p) => readFileSync(new URL(`../../../node_modules/pyodide/${p}`, import.meta.url));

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

/** End of the bracketed expression opening at js[start] ("(" or "["); skips strings and templates. */
function closing(js, start) {
  const pairs = { "(": ")", "[": "]", "{": "}" };
  const stack = [];
  for (let i = start; i < js.length; i++) {
    const c = js[i];
    if (c === '"' || c === "'" || c === "`") {
      for (i++; js[i] !== c; i++) {
        if (js[i] === "\\") i++;
        else if (c === "`" && js[i] === "$" && js[i + 1] === "{") throw new Error("template substitution in a generated literal");
      }
    } else if (pairs[c]) stack.push(pairs[c]);
    else if (c === ")" || c === "]" || c === "}") {
      if (stack.pop() !== c) throw new Error(`unbalanced ${c} at ${i}`);
      if (!stack.length) return i;
    }
  }
  throw new Error("unterminated expression");
}

const count = (hay, needle) => { let n = 0; for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++; return n; };
let cache;
const built = () => {
  if (cache) return cache;
  const html = readFileSync(htmlUrl, "utf8");
  const js = pageScript(html);
  const helperAt = js.indexOf("__forgeModuleWorkerUrl??=");
  const helper = helperAt < 0 ? null : js.slice(helperAt + "__forgeModuleWorkerUrl??=".length, closing(js, helperAt + "__forgeModuleWorkerUrl??=".length) + 1) + "()";
  const calls = [];
  for (let at = js.indexOf("__forgeModuleWorkerUrl("); at >= 0; at = js.indexOf("__forgeModuleWorkerUrl(", at + 1)) {
    const open = at + "__forgeModuleWorkerUrl".length;
    calls.push(js.slice(open + 1, closing(js, open)));
  }
  return (cache = { html, js, helper, calls });
};

function forgeBin() {
  if (process.env.FORGE) return process.env.FORGE;
  const repo = new URL("../../../../../target/debug/forge", import.meta.url);
  return existsSync(repo) ? repo.pathname : "forge";
}

test("offline build: strict CSP (no 'unsafe-eval'), one module worker, Pyodide badge text", { skip }, () => {
  const { html, js, helper, calls } = built();
  const csp = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/)?.[1] ?? "";
  assert.match(csp, /^default-src 'none'; script-src 'sha256-[^']+' blob: 'wasm-unsafe-eval'; worker-src blob:;/);
  assert.equal(csp.includes("'unsafe-eval'"), false);
  assert.ok(helper, "the page carries Forge's module-worker helper");
  assert.equal(calls.length, 1, "one module worker");
  assert.equal(js.includes("__forgeWorkerUrl("), false, "no classic Blob worker");
  assert.ok(js.includes("Starting CPython (Pyodide)"));
});

test("offline build: pyodide.asm.wasm and python_stdlib.zip are each embedded exactly once", { skip }, () => {
  const { js } = built();
  assert.equal(count(js, pkg("pyodide.asm.wasm").toString("base64")), 1, "pyodide.asm.wasm");
  assert.equal(count(js, pkg("python_stdlib.zip").toString("base64")), 1, "python_stdlib.zip");
  assert.equal(count(js, pkg("pyodide-lock.json").toString("base64")), 1, "pyodide-lock.json");
});

test("offline build: forge inspect says self-contained-offline, no runtime URLs", { skip }, () => {
  const report = JSON.parse(execFileSync(forgeBin(), ["inspect", htmlUrl.pathname, "--json"], { encoding: "utf8", maxBuffer: 64 << 20 }));
  assert.equal(report.classification, "self-contained-offline");
  assert.deepEqual(report.urls.filter((u) => u.class === "runtime"), []);
  assert.equal(report.workers, 1);
  assert.equal(report.wasm.count, 1);
  // Two `importScripts("data:text/javascript,")` probes (Pyodide's classic-worker check) are 0 bytes.
  assert.equal(report.duplicateBytes, 0);
});

/** The page side: the build's helper turns the worker's chunk table into blob module ids. */
function pageBlobs(helper, call) {
  const texts = new Map();
  class Blob { constructor(parts, options = {}) { this.text = parts.join(""); this.type = options.type ?? ""; } }
  const URLx = { createObjectURL: (blob) => { const id = `blob:null/page-${texts.size + 1}`; texts.set(id, blob.text); return id; } };
  const page = vm.createContext({ Blob, URL: URLx, Map, JSON, Error });
  vm.runInContext(`globalThis.__forgeModuleWorkerUrl=${helper}`, page);
  const url = vm.runInContext(`__forgeModuleWorkerUrl(${call})`, page);
  return { url, texts };
}

/** A module worker started from `url`, its realm without code generation from strings. */
async function startWorker(url, texts) {
  const out = [];
  const listeners = [];
  const workerBlobs = [];
  const network = [];
  const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: true } });
  const URLx = class extends URL {
    static createObjectURL(blob) { workerBlobs.push(blob?.type ?? ""); return "blob:null/worker-made"; }
    static revokeObjectURL() {}
  };
  Object.assign(context, {
    console, URL: URLx, Blob: class Blob { constructor(_, o = {}) { this.type = o.type ?? ""; } }, Response, TextDecoder, TextEncoder, performance, crypto, setTimeout, clearTimeout, queueMicrotask, atob, btoa,
    navigator: { hardwareConcurrency: 4, userAgent: "sandbox" }, location: { href: url },
    postMessage: (m) => out.push(structuredClone(m)),
    addEventListener: (type, f) => { if (type === "message") listeners.push(f); },
    importScripts: () => { throw new TypeError("Module scripts don't support importScripts()."); },
    fetch: (u, init) => {
      if (!String(u).startsWith("data:")) { network.push(String(u).slice(0, 80)); return Promise.reject(new TypeError("network is off in this sandbox")); }
      return fetch(u, init);
    },
  });
  vm.runInContext("globalThis.self = globalThis; globalThis.WorkerGlobalScope = class WorkerGlobalScope { static [Symbol.hasInstance](v) { return v === globalThis; } };", context);
  const modules = new Map();
  const load = (spec) => {
    let m = modules.get(spec);
    if (!m) {
      const text = texts.get(spec);
      if (text === undefined) throw new Error(`the worker imports only blob URLs its page made, not ${spec.slice(0, 60)}`);
      m = new vm.SourceTextModule(text, { context, identifier: spec, importModuleDynamically: (s) => run(s) });
      modules.set(spec, m);
    }
    return m;
  };
  const run = async (spec) => {
    const m = load(spec);
    if (m.status === "unlinked") await m.link(load);
    if (m.status === "linked") await m.evaluate();
    return m;
  };
  const evaluated = run(url);
  const until = async (pred, ms = 120_000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      const m = out.find(pred);
      if (m) return m;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out: ${JSON.stringify(out).slice(0, 500)}`);
  };
  const send = (data) => { for (const f of listeners) f({ data }); };
  return { context, out, workerBlobs, network, evaluated, until, send };
}

test("offline build: the bundled module worker boots CPython from the embedded bytes and runs Python", { skip, timeout: 180_000 }, async (t) => {
  const { helper, calls } = built();
  const { url, texts } = pageBlobs(helper, calls[0]);
  const start = performance.now();
  const w = await startWorker(url, texts);
  // The sandbox really refuses code from strings: a boot that needed eval would fail here.
  assert.equal(vm.runInContext("try { eval('1'); 'allowed' } catch (e) { e.name }", w.context), "EvalError");
  assert.equal(vm.runInContext("try { new Function('return 1'); 'allowed' } catch (e) { e.name }", w.context), "EvalError");

  const ready = await w.until((m) => m.type === "ready" || m.type === "fatal");
  const coldMs = performance.now() - start;
  assert.equal(ready.type, "ready", ready.message);
  assert.match(ready.interpreter, /^CPython 3\.14\.\d+ \(Pyodide 314\.0\.8, WASM, in this page\)$/);
  assert.equal(ready.wasmBytes, pkg("pyodide.asm.wasm").length);
  assert.equal(ready.wasmSha256, createHash("sha256").update(pkg("pyodide.asm.wasm")).digest("hex"));
  await w.evaluated; // the worker's top-level await has settled
  t.diagnostic(`cold boot in Node: ${ready.bootMs.toFixed(0)} ms in the worker, ${coldMs.toFixed(0)} ms from module evaluation to ready; ${texts.size} page blob(s)`);

  const run = async (id, code) => {
    w.send({ type: "run", id, code, files: [], timeoutMs: 30_000, maxOutputBytes: 4096 });
    const result = await w.until((m) => m.type === "result" && m.id === id);
    const stdout = w.out.filter((m) => m.type === "stdout" && m.id === id).map((m) => m.text).join("");
    return { result, stdout };
  };
  const version = await run(1, "import sys; print(sys.version)");
  assert.equal(version.result.ok, true, JSON.stringify(version.result.error));
  assert.match(version.stdout, /^3\.14\.\d+ \(main, /);
  assert.equal(version.stdout.trim(), ready.version);

  const sum = await run(2, "sum(range(10))");
  assert.equal(sum.result.ok, true, JSON.stringify(sum.result.error));
  assert.equal(sum.result.value, 45);

  const error = await run(3, "x = 1\nraise ValueError('boom')");
  assert.equal(error.result.ok, false);
  assert.deepEqual(error.result.error, { type: "ValueError", message: "boom", line: 2 });

  assert.deepEqual(w.network, [], "no network request");
  assert.deepEqual(w.workerBlobs, [], "the worker creates no Blob URL");
});
