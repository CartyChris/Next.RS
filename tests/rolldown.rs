//! Rolldown through Forge: lazy chunks inside one HTML file, and the `build.*` Rolldown options.

mod common;

use std::path::{Path, PathBuf};
use std::process::Command;

use base64::Engine as _;
use common::*;
use nextrs::build::inspect::{decoded_scripts, inspect_html};
use nextrs::config::Target;
use serde_json::Value;
use sha2::Digest as _;

fn read(root: &Path, rel: &str) -> String {
    std::fs::read_to_string(root.join(rel)).unwrap_or_else(|_| panic!("missing {rel}"))
}

fn write(root: &Path, rel: &str, text: &str) {
    let path = root.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn report(root: &Path) -> Value {
    serde_json::from_str(&read(root, ".forge/build-report.json")).unwrap()
}

/// Decoded JS of the chunk whose name contains `part`.
fn chunk_code(html: &str, part: &str) -> String {
    let scripts = decoded_scripts(html).unwrap();
    let names: Vec<&String> = scripts.iter().map(|(n, _)| n).collect();
    scripts.iter().find(|(n, _)| n.contains(part)).map(|(_, c)| c.clone()).unwrap_or_else(|| {
        panic!("no chunk matching {part}: {names:?}");
    })
}

fn all_js(html: &str) -> String {
    decoded_scripts(html).unwrap().into_iter().map(|(_, c)| c).collect::<Vec<_>>().join("\n")
}

/// Run the loader of a built file in Node with test doubles (tests/js/chunk-loader-harness.mjs),
/// importing the chunks whose names contain each of `parts`, in order.
fn run_loader(html: &Path, parts: &[&str]) -> Value {
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/js/chunk-loader-harness.mjs");
    let out = Command::new("node").arg(harness).arg(html).args(parts).output().expect("node is installed");
    assert!(out.status.success(), "harness failed: {}", String::from_utf8_lossy(&out.stderr));
    serde_json::from_slice(&out.stdout).unwrap()
}

async fn build_err(root: &Path, target: Target) -> String {
    match build(root, target).await {
        Ok(_) => panic!("build should fail"),
        Err(e) => format!("{e:#}"),
    }
}

/// `forge new <dir> -t vanilla`, then the page lazy-loads `app/heavy.js` on a click.
fn vanilla_with_heavy() -> PathBuf {
    let root = project("rolldown-vanilla", &[]);
    std::fs::remove_dir_all(&root).unwrap();
    nextrs::scaffold::create(&root, "vanilla").unwrap();
    write(&root, "app/heavy.js", "export function run() { globalThis.HEAVY_MARKER = 'heavy ran'; return 42; }\n");
    let page = read(&root, "app/page.js");
    let hook = r##"el.querySelector("#inc").addEventListener("click", onClick);"##;
    assert!(page.contains(hook));
    let page = page.replacen(
        hook,
        &format!(
            "{hook}\n  const button = el.querySelector(\"#inc\");\n  button.onclick = async () => (await import(\"./heavy.js\")).run();"
        ),
        1,
    );
    write(&root, "app/page.js", &page);
    root
}

#[tokio::test(flavor = "multi_thread")]
async fn first_human_test_lazy_chunk_in_one_offline_file() {
    let root = vanilla_with_heavy();
    write(&root, "forge.config.json", r#"{"title":"Forge Vanilla","build":{"offline":true}}"#);
    let result = build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let files: Vec<_> = std::fs::read_dir(root.join("dist")).unwrap().flatten().map(|e| e.file_name()).collect();
    assert_eq!(files, ["index.html"], "one file");
    assert_eq!(result.artifacts.len(), 1);
    let html = read(&root, "dist/index.html");

    let inspection = inspect_html(&html).unwrap();
    let entry = inspection.chunks.iter().find(|c| c.kind.as_str() == "entry").expect("entry chunk");
    assert!(entry.name.starts_with("client.") && entry.decoded_bytes > 1000, "{entry:?}");
    let heavy = inspection.chunks.iter().find(|c| c.name.starts_with("chunks/heavy.")).expect("lazy heavy chunk");
    assert_eq!(heavy.kind.as_str(), "lazy");
    assert!(heavy.packed_bytes > 0 && heavy.decoded_bytes > 0, "{heavy:?}");
    assert_eq!(inspection.classification, "self-contained-offline", "{:?}", inspection.urls);
    let human = inspection.human();
    assert!(human.contains("lazy") && human.contains("chunks/heavy."), "{human}");

    // The heavy code is only in its own chunk; the page (in the home route's chunk) and the
    // entry reach chunks through the loader only.
    let page_code = chunk_code(&html, "chunks/route_home.");
    assert!(page_code.contains("__forgeImport(\"chunks/heavy."), "{page_code}");
    let js = all_js(&html);
    assert!(!js.contains("import(\"./") && !js.contains("import(`./"), "every chunk import is rewritten");
    assert!(chunk_code(&html, "client.").contains("__forgeImport(\"chunks/route_home."));
    assert_eq!(js.matches("HEAVY_MARKER").count(), 1);

    // Build report: a chunks section and the start-up bytes.
    let report = report(&root);
    let chunks = report["chunks"].as_array().unwrap();
    assert!(chunks.iter().any(|c| c["kind"] == "lazy" && c["name"].as_str().unwrap().starts_with("chunks/heavy.")));
    assert!(report["entryBytes"].as_u64().unwrap() > 0);

    // Node proof (test doubles for the DOM and blob URLs): nothing is decoded until the import runs.
    let run = run_loader(&root.join("dist/index.html"), &["heavy."]);
    assert_eq!(run["setup"]["reads"], 0, "{run}");
    assert_eq!(run["setup"]["inflates"], 0, "{run}");
    let step = &run["steps"][0];
    assert_eq!(step["reads"], 1, "{run}");
    assert_eq!(step["inflates"], 1, "lazy chunks are packed: {run}");
    assert_eq!(step["run"], 42);
    assert_eq!(step["sameModule"], true);
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn shared_module_of_two_lazy_chunks_is_embedded_once() {
    const LOGO: &str = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 2 2'><rect width='2' height='2'/></svg>";
    let root = project(
        "rolldown-shared",
        &[
            ("app/logo.svg", LOGO),
            (
                "app/shared.js",
                "import logo from './logo.svg';\nlet n = 0;\nexport const SHARED = 'SHARED_MARKER';\nexport function bump() { n += 1; return n; }\nexport { logo };\n",
            ),
            (
                "app/a.js",
                "import { bump, logo, SHARED } from './shared.js';\nexport function run() { return [bump(), logo.slice(0, 5), SHARED, 'A_MARKER']; }\n",
            ),
            (
                "app/b.js",
                "import { bump } from './shared.js';\nexport function run() { return [bump(), 'B_MARKER']; }\n",
            ),
            (
                "app/page.js",
                "export function mount(el) { el.onclick = async () => { (await import('./a.js')).run(); (await import('./b.js')).run(); }; }\n",
            ),
        ],
    );
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let html = read(&root, "dist/index.html");
    let inspection = inspect_html(&html).unwrap();
    let lazy: Vec<&str> =
        inspection.chunks.iter().filter(|c| c.kind.as_str() == "lazy").map(|c| c.name.as_str()).collect();
    for part in ["chunks/a.", "chunks/b.", "chunks/shared."] {
        assert!(lazy.iter().any(|n| n.starts_with(part)), "{part} in {lazy:?}");
    }
    assert_eq!(inspection.duplicates.len(), 0, "{:?}", inspection.duplicates);
    assert_eq!(inspection.duplicate_bytes, 0);
    let svg = inspection.payloads.iter().find(|p| p.mime == "image/svg+xml").expect("svg payload");
    assert_eq!(svg.count, 1, "the shared asset is embedded once");
    let js = all_js(&html);
    assert_eq!(js.matches("SHARED_MARKER").count(), 1, "shared code once");
    assert!(chunk_code(&html, "chunks/a.").contains("\"forge-chunk:chunks/shared."));

    // a loads shared first; b reuses the same shared module instance.
    let run = run_loader(&root.join("dist/index.html"), &["chunks/a.", "chunks/b."]);
    assert_eq!(run["setup"]["reads"], 0, "{run}");
    let (a, b) = (&run["steps"][0], &run["steps"][1]);
    assert_eq!(a["reads"], 2, "a and shared: {run}");
    assert_eq!(b["reads"], 3, "b only: {run}");
    assert_eq!(a["run"], serde_json::json!([1, "data:", "SHARED_MARKER", "A_MARKER"]));
    assert_eq!(b["run"], serde_json::json!([2, "B_MARKER"]), "one shared instance");
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn runtime_url_in_a_lazy_chunk_is_found_and_offline_fails() {
    let root = project(
        "rolldown-url",
        &[
            ("app/net.js", "export function run() { return fetch('https://api.example.com/v2/lazy'); }\n"),
            (
                "app/page.js",
                "export function mount(el) { el.onclick = () => import('./net.js').then((m) => m.run()); }\n",
            ),
        ],
    );
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let html = read(&root, "dist/index.html");
    assert!(!html.contains("api.example.com"), "the URL is only inside the packed lazy chunk");
    let inspection = inspect_html(&html).unwrap();
    assert!(inspection.chunks.iter().any(|c| c.name.starts_with("chunks/net.")));
    assert!(inspection.urls.iter().any(|u| u.url == "https://api.example.com/v2/lazy"), "{:?}", inspection.urls);
    assert_eq!(inspection.classification, "connected-client");

    write(&root, "forge.config.json", r#"{"build":{"offline":true}}"#);
    let err = build_err(&root, Target::SingleHtml).await;
    assert!(err.contains("https://api.example.com/v2/lazy"), "{err}");
    assert!(!root.join("dist/index.html").exists());
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn offline_csp_hashes_the_one_executable_loader_script() {
    let root = vanilla_with_heavy();
    write(&root, "forge.config.json", r#"{"build":{"offline":true}}"#);
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let html = read(&root, "dist/index.html");
    let modules: Vec<_> = html.match_indices("<script type=\"module\"").collect();
    assert_eq!(modules.len(), 1, "one executable script");
    let open = r#"<script type="module" id="__forge_app">"#;
    let start = html.find(open).unwrap() + open.len();
    let text = &html[start..start + html[start..].find("</script>").unwrap()];
    assert!(text.contains("__forgeImport"), "the loader");
    let hash = base64::engine::general_purpose::STANDARD.encode(sha2::Sha256::digest(text.as_bytes()));
    let csp_start = html.find("Content-Security-Policy\" content=\"").unwrap();
    let csp = &html[csp_start..csp_start + html[csp_start..].find("\">").unwrap()];
    assert!(csp.contains(&format!("'sha256-{hash}'")), "{csp}");
    assert_eq!(csp.matches("'sha256-").count(), 1, "chunk elements are inert and need no hash: {csp}");
    assert!(csp.contains("script-src 'sha256-") && csp.contains(" blob: "), "{csp}");
    for (at, _) in html.match_indices("<script type=\"application/x-forge-chunk\"") {
        assert!(at < html.find("</head>").unwrap(), "chunks are in the head (kept by saveSelf)");
    }
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn workers_and_asset_urls_inside_a_lazy_chunk_stay_inline() {
    let root = project(
        "rolldown-worker",
        &[
            ("app/w.js", "self.onmessage = (e) => self.postMessage(e.data * 2);\n"),
            ("app/pic.png", "\u{89}PNG fake"),
            (
                "app/tool.js",
                "export function run() { const w = new Worker(new URL('./w.js', import.meta.url), { type: 'module' }); return [w, new URL('./pic.png', import.meta.url).href]; }\n",
            ),
            (
                "app/page.js",
                "export function mount(el) { el.onclick = () => import('./tool.js').then((m) => m.run()); }\n",
            ),
            ("forge.config.json", r#"{"build":{"offline":true}}"#),
        ],
    );
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let html = read(&root, "dist/index.html");
    let tool = chunk_code(&html, "chunks/tool.");
    assert!(tool.contains("__forgeWorkerUrl("), "{tool}");
    assert!(tool.contains("data:image/png;base64,"), "{tool}");
    let inspection = inspect_html(&html).unwrap();
    assert_eq!(inspection.workers, 1);
    assert!(inspection.payloads.iter().any(|p| p.mime == "image/png"));
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chunk_import_cycle_fails_with_the_chunk_names() {
    // build.chunks puts a1 and a2 in one chunk and b1 in another: a1 → b1 → a2 is a cycle of chunks.
    let root = project(
        "rolldown-cycle",
        &[
            ("app/ga/a1.js", "import { b1 } from '../gb/b1.js';\nexport const a1 = () => 'A1' + b1();\n"),
            ("app/ga/a2.js", "export const a2 = () => 'A2';\n"),
            ("app/gb/b1.js", "import { a2 } from '../ga/a2.js';\nexport const b1 = () => 'B1' + a2();\n"),
            (
                "app/page.js",
                "export function mount(el) { el.onclick = () => import('./ga/a1.js').then((m) => m.a1()); }\n",
            ),
            (
                "forge.config.json",
                r#"{"build":{"chunks":[{"name":"ga","test":"[\\/]app[\\/]ga[\\/]"},{"name":"gb","test":"[\\/]app[\\/]gb[\\/]"}]}}"#,
            ),
        ],
    );
    match build(&root, Target::SingleHtml).await {
        Err(e) => {
            let err = format!("{e:#}");
            assert!(err.contains("cycle (") && err.contains("chunks/ga.") && err.contains("chunks/gb."), "{err}");
        }
        Ok(_) => {
            // Rolldown breaks this cycle itself: 1.3.2 moves a2 next to b1 (the file must then load
            // in dependency order), 1.6.0 moves b1 into ga (one chunk). The cycle error is
            // unit-tested in build::chunks.
            let run = run_loader(&root.join("dist/index.html"), &["chunks/ga."]);
            let gb = run["chunks"].as_array().unwrap().iter().any(|c| c.as_str().unwrap().starts_with("chunks/gb."));
            if gb {
                assert!(run["steps"][0]["reads"].as_u64().unwrap() >= 2, "ga and gb: {run}");
            } else {
                let ga = chunk_code(&read(&root, "dist/index.html"), "chunks/ga.");
                assert!(ga.contains("B1") && ga.contains("A2"), "b1 and a2 in ga: {ga}");
            }
            assert_eq!(run["steps"][0]["sameModule"], true);
        }
    }
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn code_splitting_option_and_default_single_script() {
    let lazy = [
        ("app/x.js", "export const X = 'X_MARKER';\n"),
        (
            "app/page.js",
            "export function mount(el) { el.onclick = () => import('./x.js').then((m) => (el.textContent = m.X)); }\n",
        ),
    ];
    // Off: one script, as before Rolldown chunks were embedded.
    let root = project("rolldown-split-off", &lazy);
    write(&root, "forge.config.json", r#"{"build":{"codeSplitting":false}}"#);
    build(&root, Target::SingleHtml).await.unwrap();
    let html = read(&root, "dist/index.html");
    let i = inspect_html(&html).unwrap();
    assert_eq!(i.chunks.len(), 1, "{:?}", i.chunks);
    assert_eq!(i.chunks[0].name, "app");
    assert!(!html.contains("application/x-forge-chunk") && !html.contains("__forgeImport"));
    std::fs::remove_dir_all(root).ok();

    // Unset and no lazy import: one script.
    let root =
        project("rolldown-split-none", &[("app/page.js", "export function mount(el) { el.textContent = 'hi'; }\n")]);
    build(&root, Target::SingleHtml).await.unwrap();
    assert!(!read(&root, "dist/index.html").contains("application/x-forge-chunk"));
    // On: route modules get chunks too.
    write(&root, "forge.config.json", r#"{"build":{"codeSplitting":true}}"#);
    build(&root, Target::SingleHtml).await.unwrap();
    let i = inspect_html(&read(&root, "dist/index.html")).unwrap();
    assert!(i.chunks.iter().any(|c| c.name.starts_with("chunks/route_home.")), "{:?}", i.chunks);
    write(&root, "forge.config.json", r#"{"build":{"codeSplitting":"yes"}}"#);
    assert!(build_err(&root, Target::SingleHtml).await.contains("expected a boolean"));
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn max_entry_bytes_budget() {
    let root = vanilla_with_heavy();
    write(&root, "forge.config.json", r#"{"build":{"budget":{"maxEntryBytes":100}}}"#);
    let err = build_err(&root, Target::SingleHtml).await;
    assert!(err.contains("over maxEntryBytes 100"), "{err}");
    write(&root, "forge.config.json", r#"{"build":{"budget":{"maxEntryBytes":10000000}}}"#);
    build(&root, Target::SingleHtml).await.unwrap();
    let report = report(&root);
    assert_eq!(report["budget"]["maxEntryBytes"], 10000000);
    assert_eq!(report["budget"]["ok"], true);
    let entry = report["entryBytes"].as_u64().unwrap();
    let total_js = report["sections"]["jsBytes"].as_u64().unwrap();
    assert!(entry < total_js, "lazy code is not start-up code: {entry} vs {total_js}");
    std::fs::remove_dir_all(root).ok();
}

// ---- build.* Rolldown options ----

const PAGE: &str = "export function mount(el) { el.textContent = 'page'; }\n";

#[tokio::test(flavor = "multi_thread")]
async fn sourcemap_option() {
    let root = project("rolldown-sourcemap", &[("app/page.js", PAGE)]);
    write(&root, "forge.config.json", r#"{"build":{"sourcemap":"inline"}}"#);
    build(&root, Target::SingleHtml).await.unwrap();
    let html = read(&root, "dist/index.html");
    assert!(all_js(&html).contains("//# sourceMappingURL=data:application/json"), "inline map in the script");
    for bad in ["true", r#""hidden""#] {
        write(&root, "forge.config.json", &format!(r#"{{"build":{{"sourcemap":{bad}}}}}"#));
        let err = build_err(&root, Target::SingleHtml).await;
        assert!(err.contains("cannot be used with single-html"), "{err}");
    }
    write(&root, "forge.config.json", r#"{"build":{"sourcemap":"inline"}}"#);
    build(&root, Target::Static).await.unwrap();
    let maps = std::fs::read_dir(root.join("dist/_forge/static"))
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".map"))
        .count();
    assert_eq!(maps, 0, "inline: no map files");
    write(&root, "forge.config.json", r#"{"build":{"sourcemap":"hidden"}}"#);
    build(&root, Target::Static).await.unwrap();
    let dir = root.join("dist/_forge/static");
    let files: Vec<String> =
        std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    let js = files.iter().find(|f| f.starts_with("client.") && f.ends_with(".js")).unwrap();
    assert!(files.contains(&format!("{js}.map")), "{files:?}");
    assert!(!read(&dir, js).contains("sourceMappingURL"), "hidden: no reference");
    write(&root, "forge.config.json", r#"{"build":{"sourcemap":true}}"#);
    build(&root, Target::Static).await.unwrap();
    let js = std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .find(|f| f.starts_with("client.") && f.ends_with(".js"))
        .unwrap();
    assert!(read(&dir, &js).contains("sourceMappingURL="), "true: map file and reference");
    assert!(dir.join(format!("{js}.map")).is_file());
    write(&root, "forge.config.json", r#"{"build":{"sourcemap":"external"}}"#);
    assert!(build_err(&root, Target::Static).await.contains("\"inline\" or \"hidden\""));
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn minify_option() {
    let page = "function computeTheVeryLongAnswerValue(input) { const intermediateLongName = input * 6; globalThis.seen = intermediateLongName; return intermediateLongName * 7; }\nexport function mount(el) { el.textContent = String(computeTheVeryLongAnswerValue(Number(el.dataset.n || 1))) + computeTheVeryLongAnswerValue.name; }\n";
    let root = project("rolldown-minify", &[("app/page.js", page)]);
    let js = |root: &Path| all_js(&read(root, "dist/index.html"));
    build(&root, Target::SingleHtml).await.unwrap();
    let default = js(&root);
    assert!(!default.contains("intermediateLongName"), "minified by default in production");
    write(&root, "forge.config.json", r#"{"build":{"minify":false}}"#);
    build(&root, Target::SingleHtml).await.unwrap();
    assert!(js(&root).contains("intermediateLongName"));
    write(&root, "forge.config.json", r#"{"build":{"minify":{"mangle":false,"compress":false}}}"#);
    build(&root, Target::SingleHtml).await.unwrap();
    let no_mangle = js(&root);
    assert!(no_mangle.contains("intermediateLongName"), "mangle off keeps local names");
    assert!(!no_mangle.contains("\n\t"), "whitespace still removed");
    write(&root, "forge.config.json", r#"{"build":{"minify":{"keepNames":true}}}"#);
    build(&root, Target::SingleHtml).await.unwrap();
    assert!(!default.contains("function computeTheVeryLongAnswerValue("), "mangled by default");
    assert!(js(&root).contains("function computeTheVeryLongAnswerValue("), "keepNames keeps fn.name");
    write(&root, "forge.config.json", r#"{"build":{"minify":{"mangel":false}}}"#);
    let err = build_err(&root, Target::SingleHtml).await;
    assert!(err.contains("mangel"), "{err}");
    write(&root, "forge.config.json", r#"{"build":{"minify":"yes"}}"#);
    assert!(build_err(&root, Target::SingleHtml).await.contains("minify"));
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn legal_comments_banner_and_footer() {
    let page = "/*! LEGAL_MARKER license */\nexport function mount(el) { el.textContent = 'x'; }\n";
    let root = project("rolldown-legal", &[("app/page.js", page)]);
    let js = |root: &Path| all_js(&read(root, "dist/index.html"));
    write(&root, "forge.config.json", r#"{"build":{"legalComments":"none"}}"#);
    build(&root, Target::SingleHtml).await.unwrap();
    assert!(!js(&root).contains("LEGAL_MARKER"));
    write(&root, "forge.config.json", r#"{"build":{"legalComments":"inline"}}"#);
    build(&root, Target::SingleHtml).await.unwrap();
    assert!(js(&root).contains("LEGAL_MARKER"));
    write(&root, "forge.config.json", r#"{"build":{"legalComments":"eof"}}"#);
    let err = build_err(&root, Target::SingleHtml).await;
    assert!(err.contains("not supported by Rolldown 1.6.0"), "{err}");

    write(
        &root,
        "forge.config.json",
        r#"{"build":{"banner":"/* BANNER_MARKER */","footer":"/* FOOTER_MARKER */","compress":false}}"#,
    );
    build(&root, Target::SingleHtml).await.unwrap();
    let code = js(&root);
    assert!(code.starts_with("/* BANNER_MARKER */"), "{}", &code[..80.min(code.len())]);
    assert!(code.trim_end().ends_with("/* FOOTER_MARKER */"));
    write(&root, "forge.config.json", r#"{"build":{"banner":"x = '</SCRIPT>'"}}"#);
    let err = build_err(&root, Target::SingleHtml).await;
    assert!(err.contains("build.banner contains \"</script\""), "{err}");
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn external_is_for_the_server_target() {
    let root = project(
        "rolldown-external",
        &[
            ("app/page.js", PAGE),
            (
                "app/api/ext/route.js",
                "import { hello } from 'host-provided-module';\nexport function GET() { return new Response(hello()); }\n",
            ),
        ],
    );
    let err = build_err(&root, Target::Server).await;
    assert!(err.contains("host-provided-module"), "unresolved without external: {err}");
    write(&root, "forge.config.json", r#"{"build":{"external":["host-provided-module"]}}"#);
    build(&root, Target::Server).await.unwrap_or_else(|e| panic!("{e:#}"));
    assert!(read(&root, ".forge/server/server.js").contains("host-provided-module"));
    for target in [Target::SingleHtml, Target::Static] {
        let err = build_err(&root, target).await;
        assert!(err.contains("build.external is for the server target only"), "{err}");
    }
    write(&root, "forge.config.json", r#"{"build":{"external":[""]}}"#);
    assert!(build_err(&root, Target::Server).await.contains("non-empty"));
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn resolve_conditions_main_fields_and_alias() {
    let root = project(
        "rolldown-resolve",
        &[
            (
                "node_modules/cond-pkg/package.json",
                r#"{"name":"cond-pkg","version":"1.0.0","exports":{".":{"custom":"./custom.js","default":"./default.js"}}}"#,
            ),
            ("node_modules/cond-pkg/custom.js", "export const which = 'CUSTOM_MARKER';\n"),
            ("node_modules/cond-pkg/default.js", "export const which = 'DEFAULT_MARKER';\n"),
            (
                "node_modules/field-pkg/package.json",
                r#"{"name":"field-pkg","version":"1.0.0","main":"./main.js","module":"./module.js"}"#,
            ),
            ("node_modules/field-pkg/main.js", "export const field = 'MAIN_FIELD_MARKER';\n"),
            ("node_modules/field-pkg/module.js", "export const field = 'MODULE_FIELD_MARKER';\n"),
            ("lib/util.js", "export const util = 'ALIAS_MARKER';\n"),
            (
                "app/page.js",
                "import { which } from 'cond-pkg';\nimport { field } from 'field-pkg';\nimport { util } from '@app/util';\nexport function mount(el) { el.textContent = which + field + util; }\n",
            ),
            ("forge.config.json", r#"{"build":{"resolve":{"alias":{"@app/util":"./lib/util.js"}}}}"#),
        ],
    );
    let js = |root: &Path| all_js(&read(root, "dist/index.html"));
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let code = js(&root);
    assert!(code.contains("DEFAULT_MARKER") && code.contains("MODULE_FIELD_MARKER") && code.contains("ALIAS_MARKER"));
    write(
        &root,
        "forge.config.json",
        r#"{"build":{"resolve":{"conditions":["custom"],"mainFields":["main"],"alias":{"@app/util":"./lib/util.js"}}}}"#,
    );
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let code = js(&root);
    assert!(code.contains("CUSTOM_MARKER") && !code.contains("DEFAULT_MARKER"), "condition");
    assert!(code.contains("MAIN_FIELD_MARKER") && !code.contains("MODULE_FIELD_MARKER"), "mainFields");
    write(&root, "forge.config.json", r#"{"build":{"resolve":{"alias":{"forge:store":"./lib/util.js"}}}}"#);
    let err = build_err(&root, Target::SingleHtml).await;
    assert!(err.contains("cannot override `forge:store`"), "{err}");
    write(&root, "forge.config.json", r#"{"build":{"resolve":{"aliases":{}}}}"#);
    assert!(build_err(&root, Target::SingleHtml).await.contains("aliases"));
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn advanced_chunk_groups() {
    let root = project(
        "rolldown-chunks",
        &[
            ("app/vendor/big.js", "export const big = 'VENDOR_MARKER'.repeat(2);\n"),
            (
                "app/page.js",
                "import { big } from './vendor/big.js';\nexport function mount(el) { el.textContent = big; }\n",
            ),
            (
                "forge.config.json",
                r#"{"build":{"chunks":[{"name":"vendor","test":"[\\/]vendor[\\/]","priority":10}]}}"#,
            ),
        ],
    );
    build(&root, Target::Static).await.unwrap_or_else(|e| panic!("{e:#}"));
    let chunks: Vec<String> = std::fs::read_dir(root.join("dist/_forge/static/chunks"))
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    let vendor = chunks.iter().find(|f| f.starts_with("vendor.")).unwrap_or_else(|| panic!("{chunks:?}"));
    assert!(read(&root, &format!("dist/_forge/static/chunks/{vendor}")).contains("VENDOR_MARKER"));

    // single-html with code splitting: the group is a chunk the entry needs at start-up.
    write(
        &root,
        "forge.config.json",
        r#"{"build":{"codeSplitting":true,"chunks":[{"name":"vendor","test":"[\\/]vendor[\\/]"}]}}"#,
    );
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let i = inspect_html(&read(&root, "dist/index.html")).unwrap();
    let v = i.chunks.iter().find(|c| c.name.starts_with("chunks/vendor.")).unwrap_or_else(|| panic!("{:?}", i.chunks));
    assert_ne!(v.kind.as_str(), "entry");

    for (bad, why) in [
        (r#"[{"name":"v","test":"("}]"#, "invalid test regex"),
        (r#"[{"name":"a/b","test":"x"}]"#, "must match"),
        (r#"[{"name":"v","test":"x","prio":1}]"#, "prio"),
    ] {
        write(&root, "forge.config.json", &format!(r#"{{"build":{{"chunks":{bad}}}}}"#));
        let err = build_err(&root, Target::Static).await;
        assert!(err.contains(why), "{bad}: {err}");
    }
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn treeshake_option() {
    let root = project(
        "rolldown-treeshake",
        &[
            ("app/side.js", "export const unused = 1;\nglobalThis.SIDE_EFFECT_MARKER = 'side';\n"),
            (
                "app/lib.js",
                "export function used() { return 'USED'; }\nexport function unusedExport() { return 'UNUSED_EXPORT_MARKER'; }\n",
            ),
            (
                "app/page.js",
                "import './side.js';\nimport { used } from './lib.js';\nexport function mount(el) { el.textContent = used(); }\n",
            ),
        ],
    );
    let js = |root: &Path| all_js(&read(root, "dist/index.html"));
    build(&root, Target::SingleHtml).await.unwrap();
    let code = js(&root);
    assert!(!code.contains("UNUSED_EXPORT_MARKER") && code.contains("SIDE_EFFECT_MARKER"));
    write(&root, "forge.config.json", r#"{"build":{"treeshake":false,"minify":false}}"#);
    build(&root, Target::SingleHtml).await.unwrap();
    assert!(js(&root).contains("UNUSED_EXPORT_MARKER"), "treeshake off keeps unused exports");
    write(&root, "forge.config.json", r#"{"build":{"treeshake":{"moduleSideEffects":false}}}"#);
    build(&root, Target::SingleHtml).await.unwrap();
    assert!(!js(&root).contains("SIDE_EFFECT_MARKER"), "moduleSideEffects false drops side-effect-only imports");
    write(&root, "forge.config.json", r#"{"build":{"treeshake":{"moduleSideEffects":"no"}}}"#);
    assert!(build_err(&root, Target::SingleHtml).await.contains("treeshake"));
    std::fs::remove_dir_all(root).ok();
}

// ---- Security fixes (review of the lazy-chunk loader and the import policy) ----

/// Like [`run_loader`], with environment variables for the harness.
fn run_loader_env(html: &Path, parts: &[&str], env: &[(&str, &str)]) -> Value {
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/js/chunk-loader-harness.mjs");
    let mut cmd = Command::new("node");
    cmd.arg(harness).arg(html).args(parts);
    for (k, v) in env {
        cmd.env(k, v);
    }
    let out = cmd.output().expect("node is installed");
    assert!(out.status.success(), "harness failed: {}", String::from_utf8_lossy(&out.stderr));
    serde_json::from_slice(&out.stdout).unwrap()
}

/// The start tag and text of the chunk element named `name` in the head.
fn chunk_element_span(html: &str, name: &str) -> (usize, usize, usize) {
    let open = html.find(&format!(r#"data-name="{name}""#)).expect("chunk element");
    let start = html[..open].rfind("<script").unwrap();
    let text = open + html[open..].find('>').unwrap() + 1;
    let end = text + html[text..].find("</script>").unwrap();
    (start, text, end)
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

#[tokio::test(flavor = "multi_thread")]
async fn forged_chunk_elements_in_the_body_never_run() {
    let root = vanilla_with_heavy();
    write(&root, "forge.config.json", r#"{"title":"Forge Vanilla","build":{"offline":true}}"#);
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let html = read(&root, "dist/index.html");
    let (entry, heavy) = (chunk_name(&html, "client."), chunk_name(&html, "chunks/heavy."));
    // Markup in the prerendered body, after the head's chunks: same names, attacker code.
    let forged = format!(
        r#"<script type="application/x-forge-chunk" data-name="{entry}" data-kind="entry">globalThis.FORGED="entry";</script><script type="application/x-forge-chunk" data-name="{heavy}" data-kind="lazy">export function run(){{globalThis.FORGED="heavy";return -1}}</script>"#
    );
    let at = html.find(r#"<div id="__forge_root">"#).unwrap() + r#"<div id="__forge_root">"#.len();
    let tampered = format!("{}{forged}{}", &html[..at], &html[at..]);
    let path = root.join("dist/forged.html");
    std::fs::write(&path, &tampered).unwrap();
    let run = run_loader(&path, &["chunks/heavy.", "client."]);
    assert_eq!(run["setupError"], Value::Null, "{run}");
    let (heavy_step, entry_step) = (&run["steps"][0], &run["steps"][1]);
    assert_eq!(heavy_step["run"], 42, "the head's chunk, not the body's: {run}");
    assert_eq!(heavy_step["forged"], Value::Null, "{run}");
    assert_eq!(entry_step["forged"], Value::Null, "forged entry code never runs: {run}");
    // The genuine entry was read (it then fails in Node for want of a DOM, which is fine).
    assert_eq!(entry_step["byChunk"][&entry], 1, "{run}");
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn prerendered_markup_with_a_chunk_element_fails_the_build() {
    let root = vanilla_with_heavy();
    write(&root, "forge.config.json", r#"{"build":{"offline":true}}"#);
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let heavy = chunk_name(&read(&root, "dist/index.html"), "chunks/heavy.");
    // The page renders raw HTML: a chunk element with the lazy chunk's name lands in the body.
    let page = read(&root, "app/page.js").replacen(
        "<h1>Hello Forge</h1>",
        &format!(
            r#"<h1>Hello Forge</h1><script type="application/x-forge-chunk" data-name="{heavy}">export function run(){{globalThis.FORGED=1}}</script>"#
        ),
        1,
    );
    write(&root, "app/page.js", &page);
    let err = build_err(&root, Target::SingleHtml).await;
    assert!(err.contains("duplicate chunk") && err.contains(&heavy), "{err}");
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn tampered_or_corrupted_chunks_fail_their_integrity_check() {
    use nextrs::build::html::{base122, deflate};
    for compress in ["false", "true"] {
        let root = vanilla_with_heavy();
        write(&root, "forge.config.json", &format!(r#"{{"build":{{"offline":true,"compress":{compress}}}}}"#));
        build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
        let html = read(&root, "dist/index.html");
        let heavy = chunk_name(&html, "chunks/heavy.");
        let code = chunk_code(&html, "chunks/heavy.");
        assert!(code.contains("42"), "{code}");
        let (start, text, end) = chunk_element_span(&html, &heavy);
        // One byte of the module text changed, re-encoded as the build would.
        let changed = code.replacen("42", "43", 1);
        let element = if compress == "false" {
            format!("{}{changed}", &html[start..text])
        } else {
            let bytes = deflate(changed.as_bytes());
            format!(
                r#"<script type="application/x-forge-chunk" data-name="{heavy}" data-kind="lazy" data-deflated="{}">{}"#,
                bytes.len(),
                base122(&bytes)
            )
        };
        let corrupted = format!("{}{element}{}", &html[..start], &html[end..]);
        let path = root.join("dist/corrupted.html");
        std::fs::write(&path, &corrupted).unwrap();
        for env in [&[][..], &[("FORGE_HARNESS_NO_SUBTLE", "1")][..]] {
            let ok = run_loader_env(&root.join("dist/index.html"), &["chunks/heavy."], env);
            assert_eq!(ok["steps"][0]["run"], 42, "unmodified file works ({compress}, {env:?}): {ok}");
            let bad = run_loader_env(&path, &["chunks/heavy."], env);
            let step = &bad["steps"][0];
            let error = step["error"].as_str().unwrap_or_default();
            assert!(error.contains("integrity") && error.contains(&heavy), "{compress} {env:?}: {bad}");
            assert_eq!(step["run"], Value::Null, "{bad}");
        }
        // Attacker code in place of the chunk's text: refused, never run.
        let forged = format!(
            r#"{}<script type="application/x-forge-chunk" data-name="{heavy}" data-kind="lazy">export function run(){{globalThis.FORGED="heavy";return -1}}{}"#,
            &html[..start],
            &html[end..]
        );
        std::fs::write(&path, &forged).unwrap();
        let bad = run_loader(&path, &["chunks/heavy."]);
        assert!(bad["steps"][0]["error"].as_str().unwrap_or_default().contains("integrity"), "{bad}");
        assert_eq!(bad["steps"][0]["forged"], Value::Null, "{bad}");
        // A second element of the same name in the head: the loader stops with a readable error.
        let dup = format!("{}{}{}", &html[..start], &html[start..end + 9], &html[start..]);
        std::fs::write(&path, &dup).unwrap();
        let bad = run_loader(&path, &["chunks/heavy."]);
        assert!(bad["setupError"].as_str().unwrap_or_default().contains("duplicate chunk"), "{bad}");
        assert!(inspect_html(&dup).unwrap_err().to_string().contains("duplicate chunk"));
        std::fs::remove_dir_all(root).ok();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_loaders_own_sha256_matches() {
    let root = vanilla_with_heavy();
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let lengths = [0usize, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 1000, 70_000];
    let list = lengths.iter().map(|n| n.to_string()).collect::<Vec<_>>().join(",");
    let out = run_loader_env(&root.join("dist/index.html"), &[], &[("FORGE_HARNESS_SHA", list.as_str())]);
    for (i, &n) in lengths.iter().enumerate() {
        let bytes: Vec<u8> = (0..n).map(|i| (i % 251) as u8).collect();
        let want: String = sha2::Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(out["sha"][i], want, "length {n}");
    }
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn inspect_reads_chunk_elements_whatever_the_letter_case() {
    let root = project(
        "rolldown-case",
        &[
            ("app/net.js", "export function run() { return fetch('https://api.example.com/v2/case'); }\n"),
            (
                "app/page.js",
                "export function mount(el) { el.onclick = () => import('./net.js').then((m) => m.run()); }\n",
            ),
        ],
    );
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    let html = read(&root, "dist/index.html");
    let net = chunk_name(&html, "chunks/net.");
    let (start, _, _) = chunk_element_span(&html, &net);
    // Browsers match `script[type="application/x-forge-chunk"]` in any ASCII case.
    let upper = format!(
        "{}{}",
        &html[..start],
        html[start..].replacen(r#"type="application/x-forge-chunk""#, r#"TYPE="Application/X-Forge-Chunk""#, 1)
    );
    let i = inspect_html(&upper).unwrap();
    assert!(i.chunks.iter().any(|c| c.name == net), "{:?}", i.chunks);
    assert!(i.urls.iter().any(|u| u.url == "https://api.example.com/v2/case"), "{:?}", i.urls);
    assert_eq!(i.classification, "connected-client");
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_nul_byte_in_a_plain_chunk_fails_every_build() {
    for offline in [false, true] {
        let root = project(
            "rolldown-nul",
            &[
                ("app/z.js", "export const Z = String.raw`a\u{0}b`;\n"),
                (
                    "app/page.js",
                    "export function mount(el) { el.onclick = () => import('./z.js').then((m) => (el.textContent = m.Z)); }\n",
                ),
            ],
        );
        write(&root, "forge.config.json", &format!(r#"{{"build":{{"compress":false,"offline":{offline}}}}}"#));
        let err = build_err(&root, Target::SingleHtml).await;
        assert!(err.contains("NUL byte") && err.contains("chunks/z.") && err.contains("offset"), "{err}");
        std::fs::remove_dir_all(root).ok();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn generated_files_cannot_be_imported_by_any_spelling() {
    let spellings = [
        "import { store } from '../.forge/./generated/runtime/store.js';",
        "import { store } from '..//.forge//generated/runtime/store.js';",
        "import { store } from './../.forge/generated/../generated/runtime/store.js';",
        "const m = import('../.forge/./generated/runtime/store.js');",
        "import { store } from '../gen/runtime/store.js';",
    ];
    for (i, import) in spellings.iter().enumerate() {
        let root = project(
            "rolldown-internal",
            &[("app/page.js", &format!("{import}\nexport function render() {{ return 'x'; }}\n"))],
        );
        // A link in the project that points at the generated files.
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join(".forge/generated"), root.join("gen")).unwrap();
        let err = build_err(&root, Target::Static).await;
        assert!(err.contains("generated") && err.contains("cannot be imported"), "spelling {i} `{import}`: {err}");
        std::fs::remove_dir_all(root).ok();
    }
    // The absolute path.
    let root = project("rolldown-internal-abs", &[]);
    let abs = root.join(".forge/generated/runtime/store.js");
    write(
        &root,
        "app/page.js",
        &format!("import {{ store }} from {:?};\nexport function render() {{ return 'x'; }}\n", abs.to_string_lossy()),
    );
    let err = build_err(&root, Target::Static).await;
    assert!(err.contains("cannot be imported"), "{err}");
    std::fs::remove_dir_all(root).ok();
    // A custom outDir.
    let root = project(
        "rolldown-internal-outdir",
        &[
            ("forge.config.json", r#"{"outDir":"build"}"#),
            (
                "app/page.js",
                "import { store } from '../build/generated/runtime/store.js';\nexport function render() { return 'x'; }\n",
            ),
        ],
    );
    let err = build_err(&root, Target::Static).await;
    assert!(err.contains("cannot be imported"), "{err}");
    std::fs::remove_dir_all(root).ok();
    // Through forge:* it is fine.
    let root = project(
        "rolldown-internal-ok",
        &[(
            "app/page.js",
            "import { store } from 'forge:store';\nexport function render() { return String(!!store); }\n",
        )],
    );
    build(&root, Target::Static).await.unwrap_or_else(|e| panic!("{e:#}"));
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn alias_targets_cannot_point_into_build_outputs() {
    let root = project("rolldown-alias-out", &[("app/page.js", "export function render() { return 'x'; }\n")]);
    let abs = root.join(".forge/generated/runtime").to_string_lossy().into_owned();
    for (target, why) in [
        ("./.forge/generated/runtime/store.js", "outDir"),
        ("./.forge", "outDir"),
        ("./dist/index.html", "distDir"),
        ("./app/../.forge/generated", "outDir"),
        (abs.as_str(), "outDir"),
    ] {
        write(&root, "forge.config.json", &format!(r#"{{"build":{{"resolve":{{"alias":{{"@gen":{target:?}}}}}}}}}"#));
        let err = build_err(&root, Target::Static).await;
        assert!(err.contains("build.resolve.alias") && err.contains(why), "{target}: {err}");
    }
    write(
        &root,
        "forge.config.json",
        r#"{"outDir":"build","build":{"resolve":{"alias":{"@gen":"./build/generated"}}}}"#,
    );
    assert!(build_err(&root, Target::Static).await.contains("outDir"));
    write(&root, "forge.config.json", r#"{"build":{"resolve":{"alias":{"@lib":"./app/lib.js"}}}}"#);
    build(&root, Target::Static).await.unwrap_or_else(|e| panic!("{e:#}"));
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn banner_and_footer_follow_the_security_policy() {
    let root = project("rolldown-banner-eval", &[("app/page.js", PAGE)]);
    write(&root, "forge.config.json", r#"{"build":{"banner":"eval('1');"}}"#);
    let err = build_err(&root, Target::SingleHtml).await;
    assert!(err.contains("build.banner") && err.contains("`eval` is denied"), "{err}");
    write(&root, "forge.config.json", r#"{"build":{"footer":"new Function('x')();"}}"#);
    assert!(build_err(&root, Target::Static).await.contains("`new Function`"));
    write(&root, "forge.config.json", r#"{"build":{"banner":"import 'https://cdn.example/x.js';"}}"#);
    assert!(build_err(&root, Target::SingleHtml).await.contains("remote import"));
    write(&root, "forge.config.json", r#"{"build":{"banner":"eval('1');"},"security":{"allowEval":true}}"#);
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    // A wrapper split across banner and footer is checked as one.
    write(&root, "forge.config.json", r#"{"build":{"banner":"(function(){","footer":"eval('2')})();"}}"#);
    assert!(build_err(&root, Target::SingleHtml).await.contains("`eval` is denied"));
    write(&root, "forge.config.json", r#"{"build":{"banner":"(function(){","footer":"})();"}}"#);
    build(&root, Target::SingleHtml).await.unwrap_or_else(|e| panic!("{e:#}"));
    std::fs::remove_dir_all(root).ok();
}
