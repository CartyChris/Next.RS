// Copies MicroPython's ES module loader to app/_vendor/micropython.mjs.txt so Forge embeds it as a
// string: the worker imports it from a Blob URL at run time. (Forge treats `new URL("*.mjs")` as a
// worker to bundle, and this loader has a top-level await that a classic Blob URL worker can't
// hold.) Runs on `npm install` (postinstall); the .wasm is embedded directly with `new URL()`.
//
// Copied unchanged. The loader's only http(s) URL is an Emscripten FAQ link concatenated into a
// warning message (never fetched); `forge inspect` classes that prefix as a reference. The check
// below fails if a new version adds any other URL.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const FAQ = "https://emscripten.org/docs/getting_started/FAQ.html";
const from = new URL("../node_modules/@micropython/micropython-webassembly-pyscript/micropython.mjs", import.meta.url);
const source = readFileSync(from, "utf8");
const urls = source.match(/https?:\/\/[^\s"'`)]+/g) ?? [];
if (urls.length !== 1 || !urls[0].startsWith(FAQ)) {
  throw new Error(`micropython.mjs: expected one URL (${FAQ}…), found ${JSON.stringify(urls)}; review this script for the new version`);
}
const dir = new URL("../app/_vendor/", import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL("micropython.mjs.txt", dir), source);
