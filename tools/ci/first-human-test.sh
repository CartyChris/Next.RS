#!/usr/bin/env bash
# Rolldown first human test (mirrors tests/rolldown.rs vanilla_with_heavy): scaffold vanilla,
# lazy-import app/heavy.js on a click, build one offline HTML and check it has the lazy chunk.
# The click writes run()'s result into <output id="heavy-result"> so a browser test can read it.
#   tools/ci/first-human-test.sh <forge binary> <out dir>   -> <out dir>/first-human-test.html
set -euo pipefail
forge="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
out="$(mkdir -p "$2" && cd "$2" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
app="$work/first-human-test"
"$forge" new "$app" --template vanilla >/dev/null
printf '%s\n' "export function run() { globalThis.HEAVY_MARKER = 'heavy ran'; return 42; }" > "$app/app/heavy.js"
printf '%s\n' '{"title":"Forge Vanilla","build":{"offline":true}}' > "$app/forge.config.json"
node -e '
const fs = require("node:fs"), file = process.argv[1];
const hook = `el.querySelector("#inc").addEventListener("click", onClick);`;
const page = fs.readFileSync(file, "utf8");
if (!page.includes(hook)) throw new Error("vanilla template changed: click hook not found");
fs.writeFileSync(file, page.replace(hook, `${hook}
  el.querySelector("#inc").onclick = async () => {
    const r = (await import("./heavy.js")).run();
    const o = document.getElementById("heavy-result") ?? document.body.appendChild(Object.assign(document.createElement("output"), { id: "heavy-result" }));
    o.textContent = String(r);
  };`));
' "$app/app/page.js"
(cd "$app" && "$forge" build --target single-html --offline >/dev/null)
"$forge" inspect "$app/dist/index.html" --json | node -e '
const r = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
if (!r.chunks.some((c) => c.kind === "lazy" && c.name.startsWith("chunks/heavy."))) throw new Error("no lazy chunks/heavy.* chunk");
if (r.classification !== "self-contained-offline") throw new Error("classification " + r.classification);
console.log(`first-human-test.html: ${r.totalBytes} B, ${r.chunks.length} chunks, ${r.classification}`);
'
cp "$app/dist/index.html" "$out/first-human-test.html"
