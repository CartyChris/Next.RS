//! Module workers in one HTML file: `new Worker(new URL(...), { type: "module" })` whose code
//! needs a module (top-level await) runs as a module worker from a
//! `blob:` URL, with its lazy chunks. Proven in Node with test doubles (no browser here).

mod common;

use std::path::{Path, PathBuf};
use std::process::Command;

use common::*;
use nextrs::build::html::{base122, deflate};
use nextrs::build::inspect::{decoded_scripts, inspect_html};
use nextrs::config::Target;
use serde_json::{Value, json};

fn read(root: &Path, rel: &str) -> String {
    std::fs::read_to_string(root.join(rel)).unwrap_or_else(|_| panic!("missing {rel}"))
}

fn write(root: &Path, rel: &str, text: &str) {
    let path = root.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn chunk_code(html: &str, part: &str) -> String {
    let scripts = decoded_scripts(html).unwrap();
    scripts.iter().find(|(n, _)| n.contains(part)).map(|(_, c)| c.clone()).unwrap_or_else(|| panic!("no chunk {part}"))
}

fn all_js(html: &str) -> String {
    decoded_scripts(html).unwrap().into_iter().map(|(_, c)| c).collect::<Vec<_>>().join("\n")
}

/// tests/js/chunk-loader-harness.mjs with its Worker double (vm modules), importing `parts`.
fn run_loader(html: &Path, parts: &[&str], env: &[(&str, &str)]) -> Value {
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/js/chunk-loader-harness.mjs");
    let mut cmd = Command::new("node");
    cmd.arg("--experimental-vm-modules").arg(harness).arg(html).args(parts);
    for (k, v) in env {
        cmd.env(k, v);
    }
    let out = cmd.output().expect("node is installed");
    assert!(out.status.success(), "harness failed: {}", String::from_utf8_lossy(&out.stderr));
    serde_json::from_slice(&out.stdout).unwrap()
}

const WORKER: &str = r#"import { tag } from "./shared.js";
const boot = await Promise.resolve("booted");
self.onmessage = async (e) => {
  const heavyBefore = globalThis.WORKER_HEAVY_LOADED ?? 0;
  const heavy = await import("./heavy.js");
  self.postMessage({ boot, doc: typeof document, heavyBefore, heavyAfter: globalThis.WORKER_HEAVY_LOADED, out: heavy.run(e.data), tag: tag("worker") });
};
"#;

/// `forge new -t vanilla`; a click lazy-loads `app/py-start.js`, which starts `app/py.worker.js`
/// (top-level await, `await import("./heavy.js")`); `app/shared.js` is used in both realms.
fn app(compress: &str) -> PathBuf {
    let root = project("module-worker", &[]);
    std::fs::remove_dir_all(&root).unwrap();
    nextrs::scaffold::create(&root, "vanilla").unwrap();
    write(&root, "forge.config.json", &format!(r#"{{"title":"MW","build":{{"offline":true,"compress":{compress}}}}}"#));
    write(&root, "app/py.worker.js", WORKER);
    write(
        &root,
        "app/heavy.js",
        "globalThis.WORKER_HEAVY_LOADED = (globalThis.WORKER_HEAVY_LOADED ?? 0) + 1;\nexport function run(x) { return \"HEAVY_MARKER:\" + x; }\n",
    );
    write(
        &root,
        "app/shared.js",
        "let n = 0;\nexport function tag(who) { n += 1; return \"SHARED_MARKER:\" + who + \":\" + n; }\n",
    );
    write(
        &root,
        "app/py-start.js",
        r#"import { tag } from "./shared.js";
export function run(message = "ping") {
  const w = new Worker(new URL("./py.worker.js", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    w.onmessage = (e) => resolve({ ...e.data, page: tag("page") });
    w.onerror = (e) => reject(new Error(e.message));
    w.postMessage(message);
  });
}
"#,
    );
    let page = read(&root, "app/page.js");
    let hook = r##"el.querySelector("#inc").addEventListener("click", onClick);"##;
    assert!(page.contains(hook));
    let page = page.replacen(
        hook,
        &format!("{hook}\n  el.querySelector(\"#inc\").onclick = async () => (await import(\"./py-start.js\")).run();"),
        1,
    );
    write(&root, "app/page.js", &page);
    root
}

fn chunk_name(html: &str, prefix: &str) -> String {
    let i = inspect_html(html).unwrap();
    i.chunks
        .iter()
        .find(|c| c.name.starts_with(prefix))
        .unwrap_or_else(|| panic!("{prefix}: {:?}", i.chunks))
        .name
        .clone()
}

/// `html` with the chunk element `name` holding `code`, encoded as the build encodes it.
fn with_chunk(html: &str, name: &str, code: &str, packed: bool) -> String {
    let open = html.find(&format!(r#"data-name="{name}""#)).expect("chunk element");
    let start = html[..open].rfind("<script").unwrap();
    let text = open + html[open..].find('>').unwrap() + 1;
    let end = text + html[text..].find("</script>").unwrap();
    let element = if packed {
        let bytes = deflate(code.as_bytes());
        format!(
            r#"<script type="application/x-forge-chunk" data-name="{name}" data-kind="lazy" data-deflated="{}">{}"#,
            bytes.len(),
            base122(&bytes)
        )
    } else {
        format!("{}{code}", &html[start..text])
    };
    format!("{}{element}{}", &html[..start], &html[end..])
}

/// The worker's chunk names, as its table in the page chunk lists them: (entry, heavy).
fn worker_chunk_names(start_code: &str) -> (String, String) {
    let at = start_code.find("__forgeModuleWorkerUrl(").expect("module worker call") + "__forgeModuleWorkerUrl(".len();
    let entry: String = start_code[at + 1..].chars().take_while(|c| *c != '`' && *c != '"').collect();
    let h = start_code.find("chunks/heavy.").expect("heavy chunk in the worker table");
    let heavy: String = start_code[h..].chars().take_while(|c| *c != '`' && *c != '"').collect();
    (entry, heavy)
}

#[tokio::test(flavor = "multi_thread")]
async fn first_human_test_module_worker_in_one_offline_file() {
    let root = app("\"auto\"");
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let files: Vec<_> = std::fs::read_dir(root.join("dist")).unwrap().flatten().map(|e| e.file_name()).collect();
    assert_eq!(files, ["index.html"], "one file");
    let html = read(&root, "dist/index.html");
    let inspection = inspect_html(&html).unwrap();
    assert_eq!(inspection.classification, "self-contained-offline", "{:?}", inspection.urls);
    assert_eq!(inspection.workers, 1);
    let csp = &html[html.find("Content-Security-Policy").unwrap()..];
    let csp = &csp[..csp.find('>').unwrap()];
    assert!(csp.contains("script-src 'sha256-") && csp.contains(" blob: 'wasm-unsafe-eval'"), "{csp}");
    assert!(csp.contains("worker-src blob:"), "{csp}");

    // The worker travels inside the page chunk that starts it, as its own chunks (no classic bundle).
    let start = chunk_code(&html, "chunks/py-start.");
    let (entry, heavy) = worker_chunk_names(&start);
    assert!(entry.starts_with("py_worker.") && entry.ends_with(".js"), "{entry}");
    let js = all_js(&html);
    assert!(!js.contains("__forgeWorkerUrl("), "not a classic worker");
    assert_eq!(js.matches("HEAVY_MARKER").count(), 1, "the worker's lazy chunk is embedded once");
    // shared.js is bundled once per realm: in the page's chunks and in the worker's.
    assert_eq!(js.matches("SHARED_MARKER").count(), 2);

    let run = run_loader(&root.join("dist/index.html"), &["chunks/py-start."], &[]);
    let step = &run["steps"][0];
    assert_eq!(step["error"], Value::Null, "{run}");
    assert_eq!(
        step["run"],
        json!({
            "boot": "booted",
            "doc": "undefined",
            "heavyBefore": 0,
            "heavyAfter": 1,
            "out": "HEAVY_MARKER:ping",
            "tag": "SHARED_MARKER:worker:1",
            "page": "SHARED_MARKER:page:1",
        }),
        "top-level await ran, the lazy chunk loaded on import, and each realm has its own shared.js: {run}"
    );
    let worker = &run["workers"][0];
    assert_eq!(run["workers"].as_array().unwrap().len(), 1, "{run}");
    assert_eq!(worker["type"], "module", "{run}");
    assert_eq!(worker["fromBlob"], true, "started from a URL the page made with URL.createObjectURL: {run}");
    assert_eq!(worker["error"], Value::Null, "{run}");
    // Root, boot, entry, then the heavy chunk on import().
    assert_eq!(worker["modules"], 4, "{run}");
    assert!(heavy.starts_with("chunks/heavy."));
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn tampered_worker_chunks_are_refused() {
    for compress in ["false", "true"] {
        let root = app(compress);
        build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
        let html = read(&root, "dist/index.html");
        let start = chunk_name(&html, "chunks/py-start.");
        let code = chunk_code(&html, "chunks/py-start.");
        let (entry, heavy) = worker_chunk_names(&code);
        let swapped = code.replace(&entry, "\u{1}").replace(&heavy, &entry).replace('\u{1}', &heavy);
        assert_ne!(swapped, code);
        let edits = [
            ("worker code changed", code.replacen("HEAVY_MARKER:", "FORGED=1;", 1)),
            ("worker chunk names swapped", swapped),
        ];
        let path = root.join("dist/tampered.html");
        for (what, changed) in edits {
            std::fs::write(&path, with_chunk(&html, &start, &changed, compress == "true")).unwrap();
            let bad = run_loader(&path, &["chunks/py-start."], &[]);
            let error = bad["steps"][0]["error"].as_str().unwrap_or_default();
            assert!(error.contains("integrity") && error.contains(&start), "{compress} {what}: {bad}");
            assert_eq!(bad["workers"], Value::Null, "no worker starts ({compress} {what}): {bad}");
            assert_eq!(bad["steps"][0]["forged"], Value::Null, "{bad}");
        }
        // An element named like a worker chunk, in the head: worker chunks are never read from the DOM.
        let at = html.find("</head>").unwrap();
        let forged = format!(
            r#"{}<script type="application/x-forge-chunk" data-name="{heavy}" data-kind="lazy">globalThis.FORGED="heavy";export function run(){{return -1}}</script>{}"#,
            &html[..at],
            &html[at..]
        );
        std::fs::write(&path, forged).unwrap();
        let run = run_loader(&path, &["chunks/py-start."], &[]);
        assert_eq!(run["steps"][0]["run"]["out"], "HEAVY_MARKER:ping", "{run}");
        assert_eq!(run["workers"][0]["forged"], Value::Null, "{run}");
        std::fs::remove_dir_all(root).ok();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bogus_chunk_table_posted_to_the_worker_runs_nothing() {
    let root = app("\"auto\"");
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let run = run_loader(&root.join("dist/index.html"), &["chunks/py-start."], &[("FORGE_HARNESS_ATTACK", "1")]);
    let step = &run["steps"][0];
    // The first reply answers the bogus message: it reached the app's handler as data, nothing more.
    assert_eq!(step["run"]["out"], "HEAVY_MARKER:[object Object]", "{run}");
    assert_eq!(step["run"]["heavyAfter"], 1, "{run}");
    assert_eq!(run["workers"][0]["forged"], Value::Null, "{run}");
    assert_eq!(step["forged"], Value::Null, "{run}");
    assert_eq!(run["workers"][0]["modules"], 4, "no module beyond the worker's own: {run}");
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn workers_that_need_no_module_stay_classic() {
    let root = project("module-worker-classic", &[]);
    std::fs::remove_dir_all(&root).unwrap();
    nextrs::scaffold::create(&root, "vanilla").unwrap();
    let page = read(&root, "app/page.js");
    let hook = r##"el.querySelector("#inc").addEventListener("click", onClick);"##;
    let start = |options: &str| {
        page.replacen(
            hook,
            &format!("{hook}\n  new Worker(new URL(\"./plain.worker.js\", import.meta.url){options});"),
            1,
        )
    };
    write(&root, "app/plain.worker.js", "self.onmessage = (e) => self.postMessage(e.data + 1);\n");
    write(&root, "app/page.js", &start(", { type: \"module\" }"));
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let js = all_js(&read(&root, "dist/index.html"));
    assert!(js.contains("__forgeWorkerUrl(") && !js.contains("__forgeModuleWorkerUrl("), "{js}");
    // Top-level await in a worker started without { type: "module" } cannot run: the build says so.
    write(
        &root,
        "app/plain.worker.js",
        "const x = await Promise.resolve(1);\nself.onmessage = () => self.postMessage(x);\n",
    );
    write(&root, "app/page.js", &start(""));
    let err = match build(&root, Target::SingleHtml).await {
        Ok(_) => panic!("build should fail"),
        Err(e) => format!("{e:#}"),
    };
    assert!(err.contains("plain.worker.js") && err.contains("top-level await"), "{err}");
    std::fs::remove_dir_all(root).ok();
}

/// Regression (linux-lab, 42ed127): a `{ type: "module" }` worker whose only module feature is an
/// `import()` of its own code builds classic, with the import inlined, as before module workers.
#[tokio::test(flavor = "multi_thread")]
async fn a_worker_with_only_a_lazy_import_stays_classic() {
    let root = project("module-worker-lazy-classic", &[]);
    std::fs::remove_dir_all(&root).unwrap();
    nextrs::scaffold::create(&root, "vanilla").unwrap();
    let page = read(&root, "app/page.js");
    let hook = r##"el.querySelector("#inc").addEventListener("click", onClick);"##;
    let start = "new Worker(new URL(\"./lazy.worker.js\", import.meta.url), { type: \"module\" });";
    write(&root, "app/page.js", &page.replacen(hook, &format!("{hook}\n  {start}"), 1));
    write(
        &root,
        "app/lazy.worker.js",
        "self.onmessage = async (e) => self.postMessage((await import(\"./gpu.js\")).run(e.data));\n",
    );
    write(&root, "app/gpu.js", "export function run(x) { return \"GPU_MARKER:\" + x; }\n");
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let html = read(&root, "dist/index.html");
    assert_eq!(inspect_html(&html).unwrap().workers, 1);
    let js = all_js(&html);
    assert_eq!(js.matches("__forgeWorkerUrl(").count(), 1, "one classic worker");
    assert!(!js.contains("__forgeModuleWorkerUrl("), "not a module worker");
    assert_eq!(js.matches("GPU_MARKER").count(), 1, "the lazy import is inlined in the classic worker");
    std::fs::remove_dir_all(root).ok();
}
