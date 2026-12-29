//! Engine limits: heap, stack and CPU. Each either fails one request or recycles the worker,
//! and the server keeps answering afterwards.

mod common;

use axum::http::StatusCode;
use common::*;

/// `/api/n` counts per engine: a recycled worker starts again at 1.
fn limits_app(name: &str, config: &str) -> std::path::PathBuf {
    project(
        name,
        &[
            ("app/api/n/route.js", "let n = 0;\nexport const GET = () => ({ n: ++n });"),
            (
                "app/api/oom/route.js",
                "export function GET() { const keep = []; for (;;) keep.push(new Array(1 << 16).fill(keep.length)); }",
            ),
            ("app/api/spin/route.js", "export function GET() { for (;;) {} }"),
            (
                "app/api/deep/route.js",
                "const down = (n) => (n === 0 ? 0 : 1 + down(n - 1));\nexport const GET = (req, { searchParams }) => ({ depth: down(Number(searchParams.get('n'))) });",
            ),
            ("forge.config.json", config),
        ],
    )
}

async fn count(app: &axum::Router) -> i64 {
    let res = get(app, "/api/n").await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    serde_json::from_str::<serde_json::Value>(&res.body).unwrap()["n"].as_i64().unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn heap_exhaustion_recycles_the_worker() {
    let root = limits_app("oom", r#"{"server":{"workers":1,"memoryLimitMb":48}}"#);
    let app = serve(&root).await;
    assert_eq!((count(&app).await, count(&app).await), (1, 2));
    let oom = get(&app, "/api/oom").await;
    assert!(oom.status.is_server_error(), "{} {}", oom.status, oom.body);
    assert_eq!(count(&app).await, 1, "a fresh engine answers");
    assert_eq!(count(&app).await, 2);
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn stack_overflow_is_a_500_and_the_worker_survives() {
    let root = limits_app("stack", r#"{"server":{"workers":1}}"#);
    let app = serve(&root).await;
    assert_eq!(count(&app).await, 1);
    let deep = get(&app, "/api/deep?n=100000000").await;
    assert_eq!(deep.status, StatusCode::INTERNAL_SERVER_ERROR, "{}", deep.body);
    assert_eq!(count(&app).await, 2, "same engine, module state intact");
    assert_eq!(get(&app, "/api/deep?n=300").await.body, r#"{"depth":300}"#);
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn stack_limit_kb_sets_the_depth_that_overflows() {
    let small = limits_app("stack-small", r#"{"server":{"workers":1,"stackLimitKb":128}}"#);
    let app = serve(&small).await;
    assert_eq!(get(&app, "/api/deep?n=5000").await.status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(count(&app).await, 1, "the worker survives");
    std::fs::remove_dir_all(small).ok();

    let default = limits_app("stack-default", r#"{"server":{"workers":1}}"#);
    let app = serve(&default).await;
    assert_eq!(get(&app, "/api/deep?n=5000").await.body, r#"{"depth":5000}"#);
    std::fs::remove_dir_all(default).ok();

    let bad = project("stack-bad", &[("forge.config.json", r#"{"server":{"stackLimitKb":16}}"#)]);
    let Err(err) = build(&bad, nextrs::config::Target::Server).await else { panic!("16 KB is below the minimum") };
    assert!(format!("{err:#}").contains("server.stackLimitKb must be between 64 and 65536"), "{err:#}");
    std::fs::remove_dir_all(bad).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cpu_runaway_recycles_the_worker() {
    let root = limits_app("spin", r#"{"server":{"workers":1,"cpuMs":50}}"#);
    let app = serve(&root).await;
    assert_eq!((count(&app).await, count(&app).await), (1, 2));
    assert!(get(&app, "/api/spin").await.status.is_server_error());
    assert_eq!(count(&app).await, 1, "a fresh engine answers");
    std::fs::remove_dir_all(root).ok();
}
