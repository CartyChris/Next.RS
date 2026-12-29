//! `forge pack` keeps `import()` lazy: code behind a dynamic import is an inert chunk in the
//! packed file, decoded and run only when the import does (the single-html chunk loader).
#![cfg(feature = "pack")]

mod common;

use std::path::{Path, PathBuf};
use std::process::Command;

use common::*;
use nextrs::build::inspect::{decoded_scripts, inspect_html};
use nextrs::{config::Compress, pack};
use serde_json::Value;

const PAGE: &str = r#"<!doctype html><html><head><title>Lazy</title></head><body><button>Load</button>
<script type="module">
import { shared } from "./shared.js";
globalThis.__shared = shared;
document.querySelector("button").onclick = async () => {
  const m = await import("./heavy.js");
  return m.run();
};
globalThis.loadOther = () => import("./other.js");
</script></body></html>"#;

fn site(name: &str) -> PathBuf {
    project(
        name,
        &[
            ("index.html", PAGE),
            ("shared.js", "export const shared = 'SHARED_MARKER';\n"),
            ("util.js", "export const util = () => 'UTIL_MARKER';\n"),
            (
                "heavy.js",
                "import { shared } from './shared.js';\nimport { util } from './util.js';\nglobalThis.__heavyLoaded = true;\nexport function run() { return shared + util() + 'HEAVY_MARKER'; }\n",
            ),
            ("other.js", "import { util } from './util.js';\nexport const other = util() + 'OTHER_MARKER';\n"),
        ],
    )
}

fn options(dir: &Path, compress: Compress) -> pack::Options {
    pack::Options {
        compress,
        minify: true,
        offline: true,
        cache_dir: dir.join(".cache"),
        registry: "http://127.0.0.1:9".into(),
        ..Default::default()
    }
}

/// Runs a packed page in Node with test doubles (TEST DOUBLE, not a browser): the chunked file
/// through tests/js/chunk-loader-harness.mjs, a single inline module script as is. A fake
/// `<button>` stands in for the DOM; the script reports the heavy module's side effect at load
/// and after the click.
const RUNNER: &str = r#"
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [harness, file] = process.argv.slice(2);
const { loadChunkedHtml } = await import(pathToFileURL(harness).href);
const html = readFileSync(file, "utf8");
const button = {};
const dom = { querySelector: () => button };
const out = {};
try {
  if (html.includes('id="__forge_app"')) {
    const page = await loadChunkedHtml(html);
    out.setupError = page.setupError;
    Object.assign(globalThis.document, dom);
    out.chunks = page.names;
    out.setup = page.counts();
    await page.importChunk(page.entry);
    out.afterLoad = page.counts();
    out.counts = page.counts;
  } else {
    const code = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
    globalThis.document = dom;
    await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  }
  out.atLoad = globalThis.__heavyLoaded === true;
  out.run = await button.onclick();
  out.afterClick = globalThis.__heavyLoaded === true;
  out.other = (await globalThis.loadOther()).other;
} catch (e) {
  out.error = String(e?.message ?? e);
}
out.forged = globalThis.FORGED ?? null;
if (out.counts) out.end = out.counts();
delete out.counts;
console.log(JSON.stringify(out));
"#;

fn run_page(html: &Path) -> Value {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let runner = html.with_file_name("runner.mjs");
    std::fs::write(&runner, RUNNER).unwrap();
    let out = Command::new("node")
        .arg(&runner)
        .arg(root.join("tests/js/chunk-loader-harness.mjs"))
        .arg(html)
        .output()
        .expect("node is installed");
    assert!(out.status.success(), "runner failed: {}", String::from_utf8_lossy(&out.stderr));
    serde_json::from_slice(&out.stdout).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn dynamic_imports_in_a_packed_page_stay_lazy() {
    let dir = site("pack-lazy");
    let summary = pack::run(&dir.join("index.html"), None, options(&dir, Compress::Auto)).await.unwrap();
    let html = std::fs::read_to_string(&summary.output).unwrap();

    // What must decode before the page starts (the entry and its static imports) holds none of
    // the code behind import().
    let inspection = inspect_html(&html).unwrap();
    let scripts = decoded_scripts(&html).unwrap();
    let startup: Vec<&str> = scripts
        .iter()
        .filter(|(n, _)| inspection.chunks.iter().any(|c| &c.name == n && c.kind.as_str() != "lazy"))
        .map(|(_, c)| c.as_str())
        .collect();
    assert!(!startup.is_empty(), "{:?}", inspection.chunks);
    for marker in ["HEAVY_MARKER", "OTHER_MARKER", "UTIL_MARKER"] {
        assert!(!startup.iter().any(|c| c.contains(marker)), "{marker} is in the code decoded at page load");
    }

    // First human test: heavy.js's top-level side effect runs only after the import.
    let run = run_page(&summary.output);
    assert_eq!(run["error"], Value::Null, "{run}");
    assert_eq!(run["atLoad"], false, "heavy.js ran at page load: {run}");
    assert_eq!(run["afterClick"], true, "{run}");
    assert_eq!(run["run"], "SHARED_MARKERUTIL_MARKERHEAVY_MARKER", "{run}");
    assert_eq!(run["other"], "UTIL_MARKEROTHER_MARKER", "{run}");
    // Nothing is decoded before the entry asks; loading the entry decodes no lazy chunk.
    assert_eq!(run["setup"]["reads"], 0, "{run}");
    assert_eq!(run["setup"]["inflates"], 0, "{run}");
    let read_at_load: Vec<&String> = run["afterLoad"]["byChunk"].as_object().unwrap().keys().collect();
    assert!(!read_at_load.is_empty(), "{run}");
    for name in read_at_load {
        let kind = inspection.chunks.iter().find(|c| &c.name == name).map(|c| c.kind.as_str());
        assert!(matches!(kind, Some("entry" | "initial")), "{name} ({kind:?}) was decoded at load: {run}");
    }
    assert_eq!(run["afterLoad"]["inflates"], 0, "{run}");

    // Each module once in the file: the shared ones too.
    let js: String = scripts.iter().map(|(_, c)| c.as_str()).collect::<Vec<_>>().join("\n");
    for marker in ["SHARED_MARKER", "UTIL_MARKER", "HEAVY_MARKER", "OTHER_MARKER"] {
        assert_eq!(
            js.matches(marker).count(),
            1,
            "{marker} once: {:?}",
            scripts.iter().map(|s| &s.0).collect::<Vec<_>>()
        );
    }
    let kinds: Vec<(&str, &str)> = inspection.chunks.iter().map(|c| (c.name.as_str(), c.kind.as_str())).collect();
    assert_eq!(kinds.iter().filter(|(_, k)| *k == "entry").count(), 1, "{kinds:?}");
    assert_eq!(kinds.iter().filter(|(_, k)| *k == "lazy").count(), 3, "heavy, other and their shared util: {kinds:?}");
    let startup = startup.join("\n");
    assert!(startup.contains("SHARED_MARKER"), "{startup}");
    assert!(startup.contains("__forgeImport(\"chunks/heavy."), "{startup}");
    assert_eq!(inspection.classification, "self-contained-offline", "{:?}", inspection.urls);
    // One executable script; the chunks are inert, in the head.
    assert_eq!(html.matches("<script type=\"module\"").count(), 1, "{html}");
    let head = &html[..html.find("</head>").unwrap()];
    assert_eq!(head.matches("application/x-forge-chunk").count(), inspection.chunks.len(), "{html}");
    std::fs::remove_dir_all(dir).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tampered_packed_chunk_is_refused() {
    let dir = site("pack-lazy-tamper");
    let summary = pack::run(&dir.join("index.html"), None, options(&dir, Compress::Auto)).await.unwrap();
    let html = std::fs::read_to_string(&summary.output).unwrap();
    let open = html.find(r#"data-name="chunks/heavy."#).expect("a heavy chunk element");
    let start = html[..open].rfind("<script").unwrap();
    let name_end = open + html[open + 11..].find('"').unwrap() + 11;
    let name = &html[open + 11..name_end];
    let end = start + html[start..].find("</script>").unwrap();
    // Attacker code in place of the chunk: refused by its SHA-256, never run.
    let forged = format!(
        r#"{}<script type="application/x-forge-chunk" data-name="{name}" data-kind="lazy">globalThis.__heavyLoaded=true;globalThis.FORGED=1;export function run(){{return -1}}{}"#,
        &html[..start],
        &html[end..]
    );
    let path = dir.join("forged.html");
    std::fs::write(&path, forged).unwrap();
    let run = run_page(&path);
    let error = run["error"].as_str().unwrap_or_default();
    assert!(error.contains("integrity") && error.contains(name), "{run}");
    assert_eq!(run["forged"], Value::Null, "{run}");
    assert_eq!(run["afterClick"], Value::Null, "{run}");
    std::fs::remove_dir_all(dir).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn compress_off_keeps_dynamic_imports_inline() {
    // No blob: URLs and no DecompressionStream in the file: everything is one inline module.
    let dir = site("pack-lazy-off");
    let summary = pack::run(&dir.join("index.html"), None, options(&dir, Compress::Off)).await.unwrap();
    let html = std::fs::read_to_string(&summary.output).unwrap();
    assert!(!html.contains("application/x-forge-chunk") && !html.contains("blob"), "{html}");
    assert!(html.contains("HEAVY_MARKER"), "{html}");
    // Rolldown still defers the inlined module's evaluation to the import.
    let run = run_page(&summary.output);
    assert_eq!(run["atLoad"], false, "{run}");
    assert_eq!(run["afterClick"], true, "{run}");
    assert_eq!(run["run"], "SHARED_MARKERUTIL_MARKERHEAVY_MARKER", "{run}");
    std::fs::remove_dir_all(dir).ok();
}
