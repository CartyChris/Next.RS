// Builds every Beacon Course variant as one offline HTML file, records sizes and
// asserts each file ships only its own engines: the default build must contain no
// Babylon.js or Rapier bytes, the Canvas2D build no three.js either.
//   node tools/build-variants.mjs [--copy <dir>]   (FORGE=/path/to/forge to pick a binary)
// Variants that ship an engine (babylon, rapier) have their own package.json and
// lockfile so a default install never pulls them; each is `npm ci`-ed first.
// Compressed builds are inflated first (base122 + deflate-raw, src/build/html.rs),
// so markers are searched in the JavaScript that actually runs.
import { execFileSync } from "node:child_process";
import { readFileSync, copyFileSync, existsSync, statSync } from "node:fs";
import { inflateRawSync, gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const repoForge = join(root, "../../target/debug/forge");
const forge = process.env.FORGE ?? (existsSync(repoForge) ? repoForge : "forge");

// Strings that survive minification: Babylon's default CDN host, Rapier's
// wasm-bindgen class prefix, three.js's renderer brand flag.
const MARKERS = { babylon: "cdn.babylonjs.com", rapier: "rawintegrationparameters", three: "isWebGPURenderer" };
const VARIANTS = [
  { name: "default", dir: root, has: ["three"], lacks: ["babylon", "rapier"] },
  { name: "babylon", dir: join(root, "variants/babylon"), has: ["babylon"], lacks: ["three", "rapier"] },
  { name: "rapier", dir: join(root, "variants/rapier"), has: ["three", "rapier"], lacks: ["babylon"] },
  { name: "canvas2d", dir: join(root, "variants/canvas2d"), has: [], lacks: ["three", "babylon", "rapier"] },
];

/** The JavaScript inside a single-html file, inflated when the build compressed it. */
export function scriptOf(html) {
  const m = /const s="([^"]*)",I=\[0,10,13,34,92,60\],b=new Uint8Array\((\d+)\)/.exec(html);
  if (!m) return html;
  const [, text, len] = m, out = new Uint8Array(Number(len)), illegal = [0, 10, 13, 34, 92, 60];
  let a = 0, k = 0, j = 0;
  const put = (g) => { a = ((a << 7) | g) & 16383; if ((k += 7) > 7) { k -= 8; if (j < out.length) out[j++] = a >> k; } };
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c > 127) { put(illegal[(c >> 7) - 1]); put(c & 127); } else put(c);
  }
  return inflateRawSync(out).toString("utf8");
}

const copyTo = process.argv.includes("--copy") ? process.argv[process.argv.indexOf("--copy") + 1] : null;
const rows = [];
let failed = false;
for (const v of VARIANTS) {
  if (v.dir !== root && existsSync(join(v.dir, "package-lock.json"))) {
    execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: v.dir, stdio: ["ignore", "ignore", "inherit"] });
  }
  execFileSync(forge, ["build", "--target", "single-html", "--offline"], { cwd: v.dir, stdio: ["ignore", "ignore", "inherit"] });
  const file = join(v.dir, "dist/index.html");
  const html = readFileSync(file, "utf8");
  const report = JSON.parse(execFileSync(forge, ["inspect", file, "--json"], { encoding: "utf8" }));
  const js = scriptOf(html).toLowerCase();
  const found = Object.fromEntries(Object.entries(MARKERS).map(([k, m]) => [k, js.includes(m.toLowerCase())]));
  const problems = [...v.has.filter((k) => !found[k]).map((k) => `missing ${k}`), ...v.lacks.filter((k) => found[k]).map((k) => `contains ${k}`)];
  if (problems.length) failed = true;
  const runtime = report.urls.filter((u) => u.class === "runtime").map((u) => u.host);
  rows.push({ variant: v.name, bytes: statSync(file).size, gzip: gzipSync(readFileSync(file)).length, classification: report.classification,
    runtimeUrlHosts: [...new Set(runtime)].join(" ") || "-", engines: Object.keys(found).filter((k) => found[k]).join("+") || "canvas2d", check: problems.join("; ") || "ok" });
  if (copyTo) copyFileSync(file, join(copyTo, `beacon-course-${v.name}.html`));
}
console.table(rows);
if (failed) { console.error("variant engine check FAILED"); process.exit(1); }
console.log("variant engine check ok");
