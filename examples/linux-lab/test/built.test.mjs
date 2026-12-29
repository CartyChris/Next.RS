// Checks the offline single-html build itself (run `npm run build` first; skipped without it).
// The kernel payload is taken out of the file's lazy chunk and compared with linux.lock.json, and
// with Node >= 24.20 the bundled worker that the page starts boots those embedded bytes.
//
// Simulated, labelled: the worker's browser globals. The worker's code (the classic script the
// page turns into a Blob URL) runs in a Node worker_threads thread with `self`/`postMessage`/
// `onmessage` shimmed over its parentPort; the SDK, the kernel and the protocol are the built bytes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";
import vm from "node:vm";
import { gunzip, lock, needsNode24, sha256, stripAnsi } from "./node24.mjs";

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

/** Every chunk of the file by name, decoded. */
function chunks(html) {
  const out = new Map();
  for (const [, attrs, text] of html.matchAll(/<script type="application\/x-forge-chunk"([^>]*)>([\s\S]*?)<\/script>/g)) {
    const name = attrs.match(/ data-name="([^"]+)"/)[1];
    const len = attrs.match(/ data-deflated="(\d+)"/);
    out.set(name, len ? unbase122(text, Number(len[1])) : text);
  }
  return out;
}

const find = (map, prefix) => [...map].find(([name]) => name.startsWith(prefix))?.[1];

function workerSource(js) {
  const at = js.indexOf("__forgeWorkerUrl(") + "__forgeWorkerUrl(".length;
  const quote = js[at];
  let i = at + 1;
  for (; i < js.length; i++) { if (js[i] === "\\") i++; else if (js[i] === quote) break; }
  return vm.runInNewContext(js.slice(at, i + 1));
}

/** The kernel bundle: the gzip data URL in the payload chunk, inflated. */
function embeddedKernel(html) {
  const payload = find(chunks(html), "chunks/payload.");
  assert.ok(payload, "a lazy payload chunk");
  const urls = [...payload.matchAll(/data:application\/octet-stream;base64,([A-Za-z0-9+/=]+)/g)];
  assert.equal(urls.length, 1, "one embedded payload");
  return gunzip(Buffer.from(urls[0][1], "base64"));
}

test("offline file: CSP, lazy chunks, one worker, the locked kernel embedded once", { skip }, () => {
  const html = readFileSync(htmlUrl, "utf8");
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'/);
  const all = chunks(html);
  assert.equal(find(all, "chunks/payload.") !== undefined && find(all, "chunks/session.") !== undefined, true);
  const entry = [...all].find(([name]) => !name.startsWith("chunks/"))?.[1] ?? "";
  assert.ok(!entry.includes("data:application/octet-stream"), "the entry chunk holds no kernel");
  const session = find(all, "chunks/session.");
  assert.equal(session.split("__forgeWorkerUrl(").length - 1, 1, "one bundled worker");
  const kernel = embeddedKernel(html);
  assert.equal(kernel.length, lock().unkernel.bytes);
  assert.equal(sha256(kernel), lock().unkernel.sha256, "the embedded bytes are the locked unkernel.wasm");
  const code = [...all.values()].join("\n") + workerSource(session);
  assert.ok(!code.includes("controlplane.tailscale.com"), "no Tailscale client");
  assert.ok(!/["'`]https?:\/\/github\.com\/pithings\/unkernel\/releases/.test(code), "no distro download URL");
  assert.ok(code.includes("unkernel-not-embedded:unkernel.wasm"), "the SDK's default kernel URL is inert");
});

test("the bundled worker boots the file's embedded kernel", { skip: skip || needsNode24, timeout: 180000 }, async () => {
  const html = readFileSync(htmlUrl, "utf8");
  const code = workerSource(find(chunks(html), "chunks/session."));
  const kernel = embeddedKernel(html);
  const shim = [
    'const { parentPort } = require("node:worker_threads");',
    "globalThis.self = globalThis;",
    "globalThis.postMessage = (m) => parentPort.postMessage(m);",
    'globalThis.fetch = async (u) => { parentPort.postMessage({ type: "__net", url: String(u) }); throw new Error("network blocked"); };',
    'parentPort.on("message", (data) => globalThis.onmessage?.({ data }));',
  ].join("\n");
  const w = new Worker(`${shim}\n${code}`, { eval: true });
  const messages = [];
  let out = "";
  w.on("message", (m) => { messages.push(m); if (m.type === "output") out += m.text; });
  const until = (pred, ms, what) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const hit = pred();
      if (hit) { clearInterval(iv); resolve(hit); } else if (Date.now() - t0 > ms) { clearInterval(iv); reject(new Error(`timeout: ${what}; ${JSON.stringify(messages.filter((m) => m.type !== "output")).slice(0, 400)} ${stripAnsi(out).slice(-300)}`)); }
    }, 20);
  });
  try {
    const t0 = performance.now();
    w.postMessage({ type: "boot", kernel: kernel.buffer.slice(kernel.byteOffset, kernel.byteOffset + kernel.length), memoryMiB: 256, image: null });
    const booted = await until(() => messages.find((m) => m.type === "booted" || m.type === "error"), 60000, "booted");
    assert.equal(booted.type, "booted", booted.message);
    const kick = setInterval(() => w.postMessage({ type: "input", data: "\n" }), 500);
    await until(() => /[#$] $/m.test(stripAnsi(out)), 60000, "prompt").finally(() => clearInterval(kick));
    const promptMs = Math.round(performance.now() - t0);
    const mark = `CHALLENGE-${randomBytes(8).toString("hex")}`;
    w.postMessage({ type: "input", data: `echo ${mark}\n` });
    await until(() => new RegExp(`^${mark}$`, "m").test(stripAnsi(out)), 20000, "challenge");
    w.postMessage({ type: "exec", id: 1, command: "uname -m; cat /proc/version", input: null, binary: false });
    const r = await until(() => messages.find((m) => m.id === 1), 20000, "exec");
    assert.equal(r.type, "exec-result");
    assert.match(r.stdout, /^aarch64\nLinux version 7\.3\./);
    w.postMessage({ type: "stop" });
    const exited = await until(() => messages.find((m) => m.type === "exited"), 10000, "exited");
    assert.equal(exited.reason, "stopped by the page");
    assert.deepEqual(messages.filter((m) => m.type === "__net"), [], "no network attempts");
    console.log(`# built worker: prompt after ${promptMs} ms, ${mark} echoed, ${r.stdout.split("\n")[0]}`);
  } finally {
    await w.terminate();
  }
});
