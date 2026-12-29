//! Single-HTML inspection, strict offline builds, the build report and size budgets.

mod common;

use base64::Engine as _;
use common::*;
use nextrs::build::inspect::inspect_html;
use nextrs::config::Target;
use sha2::Digest as _;

const LOGO: &str = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 4 4'><rect width='4' height='4'/></svg>";
const FETCHER: &str = "export function mount(el) { fetch(\"https://api.example.com/v1/items\").then((r) => r.json()).then((x) => { el.textContent = String(x.length); }); }";

fn read(root: &std::path::Path, rel: &str) -> String {
    std::fs::read_to_string(root.join(rel)).unwrap_or_else(|_| panic!("missing {rel}"))
}

fn report(root: &std::path::Path) -> serde_json::Value {
    serde_json::from_str(&read(root, ".forge/build-report.json")).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn inspect_round_trips_a_packed_single_html_build() {
    let root = project(
        "inspect",
        &[
            ("app/logo.svg", LOGO),
            (
                "app/page.js",
                "import logo from './logo.svg';\nexport function mount(el) { el.innerHTML = `<img src=${logo}>`; }",
            ),
            ("app/style.css", "body { color: red; }"),
            ("forge.config.json", r#"{"build":{"compress":true}}"#),
        ],
    );
    build(&root, Target::SingleHtml).await.unwrap();
    let html = read(&root, "dist/index.html");
    let inspection = inspect_html(&html).unwrap();
    assert_eq!(inspection.total_bytes, html.len());
    assert!(inspection.sections.packed, "compress on packs the script");
    assert!(inspection.sections.js_bytes > 0 && inspection.sections.script_bytes > 0);
    assert_eq!(inspection.classification, "self-contained-offline", "{:?}", inspection.urls);
    let svg = inspection.payloads.iter().find(|p| p.mime == "image/svg+xml").expect("svg payload");
    assert_eq!((svg.count, svg.bytes), (1, LOGO.len()));
    let report = report(&root);
    assert_eq!(report["classification"], "self-contained-offline");
    assert_eq!(report["target"], "single-html");
    assert_eq!(report["totalBytes"], html.len());
    assert!(report["gzipBytes"].as_u64().unwrap() > 0);
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn offline_build_rejects_runtime_urls_and_leaves_no_artifact() {
    let root = project("offline-fetch", &[("app/page.js", FETCHER)]);
    build(&root, Target::SingleHtml).await.unwrap();
    let report = report(&root);
    assert_eq!(report["classification"], "connected-client");
    let urls = report["urls"].as_array().unwrap();
    assert!(urls.iter().any(|u| u["url"] == "https://api.example.com/v1/items"
        && u["host"] == "api.example.com"
        && u["class"] == "runtime"));
    assert!(!read(&root, "dist/index.html").contains("Content-Security-Policy"), "no CSP when not offline");

    std::fs::write(root.join("forge.config.json"), r#"{"build":{"offline":true}}"#).unwrap();
    let err = format!("{:#}", build(&root, Target::SingleHtml).await.unwrap_err());
    assert!(err.contains("https://api.example.com/v1/items"), "{err}");
    assert!(err.contains("build.offlineAllow"), "{err}");
    assert!(!root.join("dist/index.html").exists(), "a failed offline build leaves no artifact");
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn offline_allow_prefixes_pass_and_csp_hash_matches_the_app_script() {
    let root = project(
        "offline-allow",
        &[
            ("app/page.js", FETCHER),
            ("forge.config.json", r#"{"build":{"offline":true,"offlineAllow":["https://api.example.com/"]}}"#),
        ],
    );
    build(&root, Target::SingleHtml).await.unwrap();
    let html = read(&root, "dist/index.html");
    let meta_at = html.find(r#"<meta http-equiv="Content-Security-Policy" content=""#).expect("CSP meta");
    assert_eq!(meta_at, html.find("<meta charset=\"utf-8\">").unwrap() + "<meta charset=\"utf-8\">".len());
    let open = r#"<script type="module" id="__forge_app">"#;
    let start = html.find(open).unwrap() + open.len();
    let end = start + html[start..].find("</script>").unwrap();
    let hash = base64::engine::general_purpose::STANDARD.encode(sha2::Sha256::digest(&html.as_bytes()[start..end]));
    let csp_start = meta_at + r#"<meta http-equiv="Content-Security-Policy" content=""#.len();
    let csp = &html[csp_start..csp_start + html[csp_start..].find('"').unwrap()];
    assert!(csp.starts_with("default-src 'none'; script-src 'sha256-"), "{csp}");
    assert!(csp.contains(&format!("'sha256-{hash}'")), "{csp} vs {hash}");
    assert!(!csp.contains("'unsafe-eval'") && csp.contains("connect-src data: blob:"), "{csp}");
    let report = report(&root);
    assert_eq!(report["offline"], true);
    assert_eq!(report["classification"], "self-contained-offline", "allowed URLs are not runtime URLs");
    assert_eq!(report["urls"][0]["class"], "allowed");
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn offline_build_ignores_urls_in_comments_and_error_text() {
    let page = concat!(
        "// Based on https://example.org/article\n",
        "const shader = `\n\t// https://www.shadertoy.com/view/WtyXRy\n`;\n",
        "function fail(code) { return new Error(`https://react.dev/errors/` + code); }\n",
        // A code only known at run time: Rolldown 1.6.0 folds `fail(1)` into one literal.
        "export function mount(el) { el.textContent = shader + fail(el.childElementCount).message; }",
    );
    let root =
        project("offline-references", &[("app/page.js", page), ("forge.config.json", r#"{"build":{"offline":true}}"#)]);
    build(&root, Target::SingleHtml).await.unwrap();
    let report = report(&root);
    assert_eq!(report["classification"], "self-contained-offline", "{report}");
    let urls = report["urls"].as_array().unwrap();
    assert!(urls.iter().all(|u| u["class"] == "reference"), "{urls:?}");
    assert!(urls.iter().any(|u| u["url"] == "https://react.dev/errors/"), "{urls:?}");
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn corrupt_packed_script_is_reported() {
    let root = project(
        "inspect-corrupt",
        &[("app/page.js", FETCHER), ("forge.config.json", r#"{"build":{"compress":true}}"#)],
    );
    build(&root, Target::SingleHtml).await.unwrap();
    let html = read(&root, "dist/index.html");
    let start = html.find("const s=\"").unwrap() + 9;
    let len = html[start..].find('"').unwrap();
    let mut corrupt = html.clone();
    let mid = (start + len / 2..).find(|&i| corrupt.is_char_boundary(i)).unwrap();
    let cut = (mid..mid + 24).rfind(|&i| corrupt.is_char_boundary(i)).unwrap();
    corrupt.replace_range(mid..cut, &"~".repeat(cut - mid));
    let err = format!("{:#}", inspect_html(&corrupt).unwrap_err());
    assert!(err.contains("packed app script is corrupt"), "{err}");
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn duplicate_payloads_are_counted() {
    let root = project(
        "inspect-dupes",
        &[
            ("app/a.svg", LOGO),
            ("app/b.svg", LOGO),
            (
                "app/page.js",
                "import a from './a.svg';\nimport b from './b.svg';\nexport function mount(el) { el.innerHTML = `<img src=${a}><img src=${b}>`; }",
            ),
        ],
    );
    build(&root, Target::SingleHtml).await.unwrap();
    let report = report(&root);
    let dupes = report["duplicates"].as_array().unwrap();
    assert_eq!(dupes.len(), 1, "{dupes:?}");
    assert_eq!(dupes[0]["copies"], 2);
    assert_eq!(dupes[0]["mime"], "image/svg+xml");
    assert_eq!(report["duplicateBytes"], LOGO.len());
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn size_budgets_fail_the_build() {
    let page = "export function mount(el) { el.textContent = 'hello budget'; }";
    let root =
        project("budget", &[("app/page.js", page), ("forge.config.json", r#"{"build":{"budget":{"maxBytes":1000}}}"#)]);
    let err = format!("{:#}", build(&root, Target::SingleHtml).await.unwrap_err());
    assert!(err.contains("budget") && err.contains("1000"), "{err}");
    assert!(!root.join("dist/index.html").exists());
    std::fs::write(
        root.join("forge.config.json"),
        r#"{"build":{"budget":{"maxBytes":10000000,"maxGzipBytes":10000000}}}"#,
    )
    .unwrap();
    build(&root, Target::SingleHtml).await.unwrap();
    assert_eq!(report(&root)["budget"]["ok"], true);
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn offline_config_is_validated() {
    let page = "export function mount(el) { el.textContent = 'x'; }";
    let root =
        project("offline-config", &[("app/page.js", page), ("forge.config.json", r#"{"build":{"ofline":true}}"#)]);
    let err = format!("{:#}", build(&root, Target::SingleHtml).await.unwrap_err());
    assert!(err.contains("unknown field"), "{err}");
    std::fs::write(root.join("forge.config.json"), r#"{"build":{"offline":true}}"#).unwrap();
    let err = format!("{:#}", build(&root, Target::Server).await.unwrap_err());
    assert!(err.contains("--offline needs --target single-html"), "{err}");
    std::fs::remove_dir_all(root).ok();
}

fn inspect_cli(file: &std::path::Path, extra: &[&str]) -> (serde_json::Value, String) {
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_forge"))
        .arg("inspect")
        .arg(file)
        .arg("--json")
        .args(extra)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    (serde_json::from_slice(&out.stdout).unwrap(), String::from_utf8_lossy(&out.stderr).into_owned())
}

#[tokio::test(flavor = "multi_thread")]
async fn inspect_takes_allow_prefixes_and_the_project_offline_allow() {
    let root = project("inspect-allow", &[("app/page.js", FETCHER)]);
    build(&root, Target::SingleHtml).await.unwrap();
    let dist = root.join("dist/index.html");
    let (plain, stderr) = inspect_cli(&dist, &[]);
    assert_eq!(plain["classification"], "connected-client");
    assert!(!stderr.contains("offlineAllow"), "no config yet: {stderr}");

    let (allowed, _) = inspect_cli(&dist, &["--allow", "https://nope.example/", "--allow", "https://api.example.com/"]);
    assert_eq!(allowed["classification"], "self-contained-offline");
    assert!(
        allowed["urls"]
            .as_array()
            .unwrap()
            .iter()
            .any(|u| u["url"] == "https://api.example.com/v1/items" && u["class"] == "allowed")
    );

    std::fs::write(root.join("forge.config.json"), r#"{"build":{"offlineAllow":["https://api.example.com/"]}}"#)
        .unwrap();
    let (from_config, stderr) = inspect_cli(&dist, &[]);
    assert_eq!(from_config["classification"], "self-contained-offline");
    assert!(
        stderr.contains("build.offlineAllow") && stderr.contains("forge.config.json"),
        "names the config: {stderr}"
    );

    // Only <project>/dist/index.html picks up the project's config.
    let copy = root.join("copy.html");
    std::fs::copy(&dist, &copy).unwrap();
    let (elsewhere, stderr) = inspect_cli(&copy, &[]);
    assert_eq!(elsewhere["classification"], "connected-client");
    assert!(!stderr.contains("offlineAllow"), "{stderr}");
    std::fs::remove_dir_all(root).ok();
}

#[test]
fn emscripten_faq_link_in_a_loader_warning_is_a_reference() {
    // The shape of @micropython/micropython-webassembly-pyscript 1.29.0-6 micropython.mjs:1:8945.
    let html = "<script>isFileURI(f)&&err(`warning: Loading from a file URI (${f}) is not supported in most browsers. \
                See https://emscripten.org/docs/getting_started/FAQ.html#how-do-i-run-a-local-webserver-for-testing-why-does-my-program-stall-in-downloading-or-preparing`)</script>";
    let i = inspect_html(html).unwrap();
    assert_eq!(i.classification, "self-contained-offline", "{:?}", i.urls);
    assert_eq!(i.runtime_urls(), 0);
    assert_eq!(i.urls.len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn offline_inline_script_has_no_cr_and_its_hash_matches() {
    let root = project(
        "offline-crlf",
        &[
            (
                "app/page.js",
                "/*! Legal notice\r\n * line two\r * line three */\r\nexport function mount(el) {\r\n  el.textContent = `a\r\nb`;\r\n}\r\n",
            ),
            ("forge.config.json", r#"{"build":{"offline":true,"compress":false}}"#),
        ],
    );
    build(&root, Target::SingleHtml).await.unwrap();
    let html = read(&root, "dist/index.html");
    assert!(!html.contains('\r'), "no CR may reach the file");
    assert!(html.contains("/*! Legal notice\n"), "legal comment kept, LF-normalised");
    let open = r#"<script type="module" id="__forge_app">"#;
    let start = html.find(open).unwrap() + open.len();
    let end = start + html[start..].find("</script>").unwrap();
    let hash = base64::engine::general_purpose::STANDARD.encode(sha2::Sha256::digest(&html.as_bytes()[start..end]));
    assert!(html.contains(&format!("'sha256-{hash}'")), "CSP hashes the text the file holds");
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn offline_build_rejects_a_nul_byte_in_the_app_script() {
    let root = project(
        "offline-nul",
        &[
            ("app/page.js", "/*! a\0b */\nexport function mount(el) { el.textContent = `a\0b`; }"),
            ("forge.config.json", r#"{"build":{"offline":true,"compress":false}}"#),
        ],
    );
    let err = format!("{:#}", build(&root, Target::SingleHtml).await.unwrap_err());
    assert!(err.contains("NUL") && err.contains("offset"), "{err}");
    assert!(!root.join("dist/index.html").exists());
    std::fs::remove_dir_all(root).ok();
}
