//! Code splitting where Rolldown 1.3.2 (and still 1.6.0) merged its runtime helpers into a shared chunk that then ran
//! before a chunk that comes first in source order (seen in the Babylon.js course variant): debug
//! builds panicked in `compute_cross_chunk_links`, release builds evaluated the chunks out of order.

mod common;

use std::path::Path;
use std::process::Command;

use common::*;
use nextrs::config::{Mode, Project, Target};

/// The smallest graph found: `h.js` is shared by two routes, so it is a common chunk that hosts
/// the runtime; `c.js` needs a runtime helper (a namespace object) and loads `h.js` only through
/// `y.js`, after `x.js`.
fn runtime_host_project() -> std::path::PathBuf {
    project(
        "runtime-host-order",
        &[
            ("forge.config.json", r#"{ "title": "order" }"#),
            ("package.json", r#"{ "name": "order", "private": true, "type": "module" }"#),
            (
                "app/page.js",
                "import './h.js';\nexport const meta = { title: 'home' };\nexport function mount(el) {\n  el.onclick = async () => { await import('./c.js'); await import('./y.js'); };\n}\n",
            ),
            (
                "app/b/page.js",
                "import '../x.js';\nimport '../h.js';\nexport const meta = { title: 'b' };\nexport function mount(el) { el.textContent = 'b'; }\n",
            ),
            ("app/x.js", "(globalThis.order ??= []).push('x');\n"),
            ("app/h.js", "(globalThis.order ??= []).push('h');\n"),
            ("app/y.js", "import './h.js';\nglobalThis.order.push('y');\n"),
            (
                "app/c.js",
                "import './x.js';\nimport './y.js';\nimport * as self from './c.js';\nglobalThis.order.push('c ' + typeof self);\n",
            ),
        ],
    )
}

/// Load the chunk of `c.js` alone in Node and return the order in which the modules ran.
fn evaluation_order(chunks: &Path) -> String {
    let file = std::fs::read_dir(chunks)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .find(|n| n.starts_with("c.") && n.ends_with(".js"))
        .expect("a chunk for c.js");
    let script = "await import(process.argv[1]); console.log(JSON.stringify(globalThis.order));";
    let out = Command::new("node")
        .args(["--input-type=module", "-e", script])
        .arg(chunks.join(file))
        .output()
        .expect("node is installed");
    assert!(out.status.success(), "node failed: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[tokio::test(flavor = "multi_thread")]
async fn shared_runtime_host_keeps_source_evaluation_order() {
    let root = runtime_host_project();
    build(&root, Target::Static).await.unwrap_or_else(|e| panic!("build failed: {e:#}"));
    // `c.js` imports `x.js` first, then `y.js`, which imports `h.js`.
    assert_eq!(evaluation_order(&root.join("dist/_forge/static/chunks")), r#"["x","h","y","c object"]"#);
}

#[tokio::test(flavor = "multi_thread")]
async fn shared_runtime_host_builds_for_the_server_target_and_checks() {
    let root = runtime_host_project();
    build(&root, Target::Server).await.unwrap_or_else(|e| panic!("build failed: {e:#}"));
    // `forge check` bundles the client the same way.
    let project = Project::load(&root, Target::Server, Mode::Prod).unwrap();
    nextrs::build::check(&project).await.unwrap_or_else(|e| panic!("check failed: {e:#}"));
}
