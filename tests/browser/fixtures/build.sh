#!/usr/bin/env bash
# Build the browser smoke fixtures as offline single files (copies in a temp dir; the repo stays clean):
#   module-worker/ -> forge build --target single-html --offline  -> <out dir>/module-worker.html
#   pack-lazy/     -> forge pack --offline                         -> <out dir>/pack-lazy.html
#   tests/browser/fixtures/build.sh <forge binary> <out dir>
set -euo pipefail
forge="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
out="$(mkdir -p "$2" && cd "$2" && pwd)"
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cp -R "$here/module-worker" "$here/pack-lazy" "$work/"
(cd "$work/module-worker" && "$forge" build --target single-html --offline >/dev/null)
"$forge" pack "$work/pack-lazy/index.html" -o "$work/pack-lazy.html" --offline >/dev/null
check() { # file, expected lazy chunk prefix, expected workers
  "$forge" inspect "$1" --json | node -e '
const r = JSON.parse(require("node:fs").readFileSync(0, "utf8")), [name, lazy, workers] = process.argv.slice(1);
if (r.classification !== "self-contained-offline") throw new Error(name + ": classification " + r.classification);
if (!r.chunks.some((c) => c.kind === "lazy" && c.name.startsWith(lazy))) throw new Error(name + ": no lazy " + lazy + "* chunk");
if (r.workers !== Number(workers)) throw new Error(name + ": " + r.workers + " workers, expected " + workers);
console.log(`${name}: ${r.totalBytes} B, ${r.chunks.length} chunks, ${r.workers} workers, ${r.classification}`);
' "$(basename "$1")" "$2" "$3"
}
cp "$work/module-worker/dist/index.html" "$out/module-worker.html"
cp "$work/pack-lazy.html" "$out/pack-lazy.html"
check "$out/module-worker.html" chunks/py-start. 1
check "$out/pack-lazy.html" chunks/heavy. 0
