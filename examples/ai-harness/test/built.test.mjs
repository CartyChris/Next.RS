// Checks the offline single-html build itself (run `npm run build` first; skipped without it):
// unpacks the page script, proves the hosted-provider code is absent, and runs the bundled
// router worker, as the classic script the page starts, in a sandbox on the embedded wasm/model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import vm from "node:vm";

const htmlUrl = new URL("../dist/index.html", import.meta.url);
const skip = existsSync(htmlUrl) ? false : "dist/index.html not built (npm run build)";

function unbase122(s, len) {
  const I = [0, 10, 13, 34, 92, 60];
  const b = new Uint8Array(len);
  let a = 0, k = 0, j = 0;
  const p = (g) => { a = ((a << 7) | g) & 16383; if ((k += 7) > 7) b[j++] = a >> (k -= 8); };
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c > 127) { p(I[(c >> 7) - 1]); p(c & 127); } else p(c); }
  return inflateRawSync(b).toString("utf8");
}

// All the page's code: the packed app script, or every chunk of a build with lazy chunks.
function pageScript(html) {
  const chunks = [...html.matchAll(/<script type="application\/x-forge-chunk"([^>]*)>([\s\S]*?)<\/script>/g)];
  if (chunks.length) {
    return chunks.map(([, attrs, text]) => {
      const len = attrs.match(/ data-deflated="(\d+)"/);
      return len ? unbase122(text, Number(len[1])) : text;
    }).join("\n");
  }
  const m = html.match(/const s="([^"]*)",I=\[0,10,13,34,92,60\],b=new Uint8Array\((\d+)\)/);
  return m ? unbase122(m[1], Number(m[2])) : html;
}

function workerSource(js) {
  const at = js.indexOf("__forgeWorkerUrl(") + "__forgeWorkerUrl(".length;
  const quote = js[at];
  let i = at + 1;
  for (; i < js.length; i++) { if (js[i] === "\\") i++; else if (js[i] === quote) break; }
  return vm.runInNewContext(js.slice(at, i + 1));
}

test("offline build: no hosted providers, one embedded worker, badge present", { skip }, () => {
  const html = readFileSync(htmlUrl, "utf8");
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'/);
  const js = pageScript(html);
  assert.ok(js.includes("Offline · ONNX Runtime Web 1.31.1 · WASM single-thread"));
  for (const s of ["api.openai.com", "api.anthropic.com", "generativelanguage.googleapis.com", "Ask hosted model"]) {
    assert.ok(!js.includes(s), `offline page must not contain ${s}`);
  }
  assert.equal(js.split("__forgeWorkerUrl(").length - 1, 1);
});

test("offline build: the bundled worker routes the parity texts on embedded bytes", { skip, timeout: 60000 }, async () => {
  const code = workerSource(pageScript(readFileSync(htmlUrl, "utf8")));
  const out = [];
  const listeners = [];
  const g = {
    console, fetch, URL, Blob, Response, TextDecoder, TextEncoder, WebAssembly, performance, crypto, setTimeout, clearTimeout,
    queueMicrotask, atob, btoa, navigator: { hardwareConcurrency: 4, userAgent: "sandbox" }, location: { href: "blob:null/worker" },
    postMessage: (m) => out.push(m),
    addEventListener: (type, f) => { if (type === "message") listeners.push(f); },
    importScripts: () => { throw new Error("importScripts is not available"); },
  };
  g.self = g;
  g.globalThis = g;
  vm.createContext(g);
  const realFetch = fetch;
  g.fetch = (url, init) => {
    assert.ok(String(url).startsWith("data:"), `worker fetched ${String(url).slice(0, 40)}`);
    return realFetch(url, init);
  };
  vm.runInContext(code, g);
  const until = async (pred) => {
    for (let t = 0; t < 3000; t++) {
      const m = out.find(pred);
      if (m) return m;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out: ${JSON.stringify(out)}`);
  };
  const ready = await until((m) => m.type === "ready" || m.type === "error");
  assert.equal(ready.type, "ready", ready.message);
  const manifest = JSON.parse(readFileSync(new URL("../model/model-manifest.json", import.meta.url), "utf8"));
  assert.equal(ready.modelSha256, manifest.artifacts["model.onnx"]);
  const cases = JSON.parse(readFileSync(new URL("../model/vectors.json", import.meta.url), "utf8")).cases;
  for (const f of listeners) f({ data: { type: "route", runId: 1, snippets: cases.map((c) => c.text) } });
  const done = await until((m) => m.type === "done" || m.type === "error");
  assert.equal(done.type, "done", done.message);
  const results = out.filter((m) => m.type === "result");
  assert.equal(results.length, cases.length);
  for (const r of results) {
    const c = cases[r.index];
    assert.equal(r.label, c.label);
    for (const t of r.top) assert.ok(Math.abs(t.p - c.probs[ready.labels.indexOf(t.label)]) <= 1e-5);
  }
});
