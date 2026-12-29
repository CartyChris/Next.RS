// Prepares the embedded Linux guest from node_modules/unkernel (runs on `npm install` and before
// `npm run build`). Reads only local files; never fetches anything.
//
// 1. Checks the installed package against linux.lock.json (written by
//    `forge linux add busybox --embed`): exact version and sha256 of dist/unkernel.wasm.
// 2. app/_vendor/unkernel.wasm.gz: the kernel bundle (Linux + BusyBox initramfs), gzip -9. The page
//    embeds it as a data URL in a lazy chunk and inflates it with DecompressionStream at Boot.
// 3. app/_vendor/unkernel/: the browser SDK (web.mjs + its chunks) with four patches, because Forge
//    bundles every `new URL("./x", import.meta.url)` it sees:
//    - the default kernel, GL and Vulkan asset URLs become inert `unkernel-not-embedded:` URLs (the
//      page always passes `kernel` bytes; GL and Vulkan are off), so nothing else is inlined;
//    - the Tailscale client import rejects (no networking in this build);
//    - three error messages say "localhost" instead of "http://localhost", so the offline check
//      sees no URL (they are Web Serial/Bluetooth/USB hints, never fetched).
//    Each patch must match its expected count, so a new upstream version fails here instead of drifting.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const here = (p) => new URL(`../${p}`, import.meta.url);
const pkg = (p) => here(`node_modules/unkernel/${p}`);

let lock;
try {
  lock = JSON.parse(readFileSync(here("linux.lock.json"), "utf8"));
} catch (e) {
  throw new Error(`linux.lock.json missing or unreadable (${e.message}): run forge linux add busybox --embed`);
}
let version;
try {
  version = JSON.parse(readFileSync(pkg("package.json"), "utf8")).version;
} catch {
  throw new Error(`node_modules/unkernel missing: run npm install unkernel@${lock.unkernel.version}`);
}
if (version !== lock.unkernel.version) {
  throw new Error(`unkernel ${version} installed, linux.lock.json pins ${lock.unkernel.version}: run npm ci`);
}
const wasm = readFileSync(pkg("dist/unkernel.wasm"));
const sha = createHash("sha256").update(wasm).digest("hex");
if (sha !== lock.unkernel.sha256 || wasm.length !== lock.unkernel.bytes) {
  throw new Error(`dist/unkernel.wasm is ${wasm.length} bytes, sha256 ${sha}; linux.lock.json expects ${lock.unkernel.bytes} bytes, ${lock.unkernel.sha256}`);
}

const PATCHES = {
  "dist/web.mjs": [
    ['new URL("./unkernel.wasm", import.meta.url)', 'new URL("unkernel-not-embedded:unkernel.wasm")'],
    ['new URL("./virgl.mjs", import.meta.url)', 'new URL("unkernel-not-embedded:virgl.mjs")'],
    ['new URL("./virgl.wasm", import.meta.url)', 'new URL("unkernel-not-embedded:virgl.wasm")'],
    ['new URL("./kwvk-naga.wasm", import.meta.url)', 'new URL("unkernel-not-embedded:kwvk-naga.wasm")'],
    ["needs a secure context (https, or http://localhost)", "needs a secure context (https, or localhost)", 3],
  ],
  "dist/_chunks/core.mjs": [
    ['import("./client.mjs")', 'Promise.reject(new Error("Tailscale is not part of the offline Linux Lab build"))'],
  ],
  "dist/_chunks/vk-host.mjs": [],
  "dist/_chunks/vk-shader.mjs": [],
};

const out = here("app/_vendor/");
mkdirSync(new URL("unkernel/_chunks/", out), { recursive: true });
for (const [file, patches] of Object.entries(PATCHES)) {
  let text = readFileSync(pkg(file), "utf8");
  for (const [from, to, count = 1] of patches) {
    const n = text.split(from).length - 1;
    if (n !== count) throw new Error(`${file}: expected ${count} \`${from}\`, found ${n}; review tools/prepare.mjs for unkernel ${version}`);
    text = text.replaceAll(from, to);
  }
  if (/new URL\("\.\.?\//.test(text)) throw new Error(`${file}: an unpatched new URL("./…") would be bundled`);
  writeFileSync(new URL(file.replace(/^dist\//, "unkernel/"), out), text);
}
// Generated files: never committed, whatever the project's own .gitignore says.
writeFileSync(new URL(".gitignore", out), "*\n");
// Types for the patched copy are the package's own.
writeFileSync(new URL("unkernel/web.d.mts", out), 'export * from "unkernel/web";\n');
const gz = gzipSync(wasm, { level: 9 });
writeFileSync(new URL("unkernel.wasm.gz", out), gz);
console.log(`linux-lab: unkernel ${version}, unkernel.wasm ${wasm.length} B (sha256 ${sha.slice(0, 16)}…) -> unkernel.wasm.gz ${gz.length} B; SDK copied with ${Object.values(PATCHES).flat().length} patches`);
