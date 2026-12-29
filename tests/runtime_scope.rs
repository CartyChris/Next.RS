//! Request-scoped work (timers and fetches end with their request), generational body
//! handles, and fake services (`server.provide`).

mod common;

use std::{path::Path, time::Duration};

use axum::{Router, http::StatusCode};
use common::*;
use nextrs::{
    build,
    config::{Mode, Project, Target},
    server::{App, Server},
};

/// `forge dev`-style app: dev build, dev server (fake services allowed).
async fn serve_dev(root: &Path) -> Router {
    let project = Project::load(root, Target::Server, Mode::Dev).unwrap();
    let result = build::build(&project).await.unwrap_or_else(|e| panic!("build failed: {e:#}"));
    let app = App::new(project, result.manifest, result.server_code).await.unwrap();
    let server = Server::new(false);
    server.set_app(app);
    server.router()
}

async fn json(app: &Router, uri: &str) -> serde_json::Value {
    let res = get(app, uri).await;
    assert_eq!(res.status, StatusCode::OK, "{uri}: {}", res.body);
    serde_json::from_str(&res.body).unwrap_or_else(|e| panic!("{uri}: {e}: {}", res.body))
}

const STATE: &str = "export const state = { ticks: 0, module: 0, hung: 0 };\nsetInterval(() => state.module++, 5);\n";

fn scope_app(name: &str, config: &str) -> std::path::PathBuf {
    project(
        name,
        &[
            ("app/state.js", STATE),
            (
                "app/api/start/route.js",
                "import { state } from '../../state.js';\nexport function GET() { setInterval(() => state.ticks++, 5); setTimeout(() => state.ticks += 1000, 40); return { started: true }; }",
            ),
            (
                "app/api/hang/route.js",
                "import { state } from '../../state.js';\nexport async function GET() { setInterval(() => state.hung++, 5); await new Promise(() => {}); }",
            ),
            ("app/api/count/route.js", "import { state } from '../../state.js';\nexport const GET = () => state;"),
            ("forge.config.json", config),
        ],
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn timers_started_by_a_request_stop_when_its_response_ends() {
    let root = scope_app("scope", r#"{"server":{"workers":1,"timeoutMs":300}}"#);
    let app = serve(&root).await;
    assert_eq!(json(&app, "/api/start").await["started"], true);
    tokio::time::sleep(Duration::from_millis(60)).await;
    let first = json(&app, "/api/count").await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    let later = json(&app, "/api/count").await;
    assert_eq!(first["ticks"], later["ticks"], "the request's interval and timeout no longer fire");
    assert!(later["ticks"].as_i64().unwrap() < 1000, "the 40 ms timeout never fired: {later}");
    assert!(later["module"].as_i64() > first["module"].as_i64(), "module-level timers keep running");

    // A request that times out (504) loses its timers too.
    assert_eq!(get(&app, "/api/hang").await.status, StatusCode::GATEWAY_TIMEOUT);
    tokio::time::sleep(Duration::from_millis(30)).await;
    let a = json(&app, "/api/count").await["hung"].clone();
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(json(&app, "/api/count").await["hung"], a, "the timed-out request's interval stopped");
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn request_scope_false_keeps_the_old_lifetime() {
    let root = scope_app("scope-off", r#"{"server":{"workers":1,"requestScope":false}}"#);
    let app = serve(&root).await;
    json(&app, "/api/start").await;
    tokio::time::sleep(Duration::from_millis(60)).await;
    let first = json(&app, "/api/count").await["ticks"].as_i64().unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    let later = json(&app, "/api/count").await["ticks"].as_i64().unwrap();
    assert!(later > first, "with requestScope off the interval outlives the request ({first} -> {later})");
    std::fs::remove_dir_all(root).ok();
}

const FAKES: &str = r#"{"server":{"workers":1,"allowFetch":["api.test","down.test"],"provide":{"fetch":{
  "https://api.test/": "fixtures/user.json",
  "https://api.test/notes": "fixtures/notes.txt",
  "https://down.test/503": { "status": 503 },
  "https://down.test/reset": { "error": "reset" },
  "https://elsewhere.test/": "fixtures/user.json"
}}}}"#;

fn fake_app(name: &str) -> std::path::PathBuf {
    project(
        name,
        &[
            ("fixtures/user.json", r#"{"name":"Ada"}"#),
            ("fixtures/notes.txt", "plain notes"),
            (
                "app/api/hit/route.js",
                "export async function GET() { const r = await fetch('https://api.test/users/1'); const n = await fetch('https://api.test/notes/2');\n\
                 return { status: r.status, type: r.headers.get('content-type'), user: await r.json(), notes: await n.text(), notesType: n.headers.get('content-type') }; }",
            ),
            (
                "app/api/faults/route.js",
                "export async function GET() { const down = await fetch('https://down.test/503');\n\
                 const reset = await fetch('https://down.test/reset').then(() => 'answered', (e) => e.message);\n\
                 const blocked = await fetch('https://elsewhere.test/x').then(() => 'answered', (e) => e.message);\n\
                 return { down: down.status, body: await down.text(), reset, blocked }; }",
            ),
            (
                "app/api/forged/route.js",
                "export async function GET() { const r = await fetch('https://api.test/a'); const s = new ReadableStream({ start: (c) => c.close() }); s._handle = r.body._handle + 0.5; return new Response(s); }",
            ),
            (
                "app/api/stale/route.js",
                "export async function GET() { const a = await fetch('https://api.test/a'); if (a.body._handle !== undefined) throw new Error('handle exposed');\n\
                 await a.body.cancel(); await fetch('https://api.test/b');\n\
                 const s = new ReadableStream({ start: (c) => c.close() }); s._handle = 1048576; return new Response(s); }",
            ),
            ("app/state.js", "export const kept = {};"),
            (
                "app/api/keep/route.js",
                "import { kept } from '../../state.js';\nexport async function GET() { kept.res = await fetch('https://api.test/kept'); return { kept: true }; }",
            ),
            (
                "app/api/later/route.js",
                "import { kept } from '../../state.js';\nexport async function GET() { return new Response(await kept.res.text()); }",
            ),
            ("forge.config.json", FAKES),
        ],
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn provided_fetches_answer_from_fixtures_and_inject_faults() {
    let root = fake_app("provide");
    let app = serve_dev(&root).await;
    let hit = json(&app, "/api/hit").await;
    assert_eq!(hit["status"], 200);
    assert_eq!(hit["type"], "application/json");
    assert_eq!(hit["user"]["name"], "Ada");
    assert_eq!(hit["notes"], "plain notes", "the longest prefix wins");
    assert_eq!(hit["notesType"], "text/plain; charset=utf-8");

    let faults = json(&app, "/api/faults").await;
    assert_eq!(faults["down"], 503);
    assert_eq!(faults["body"], "");
    assert!(faults["reset"].as_str().unwrap().contains("connection reset"), "{faults}");
    assert!(
        faults["blocked"].as_str().unwrap().contains("not allowed"),
        "server.allowFetch still applies to provided URLs: {faults}"
    );
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn production_refuses_fake_services() {
    let root = fake_app("provide-prod");
    let Err(err) = build(&root, Target::Server).await else { panic!("a production build refuses server.provide") };
    assert!(format!("{err:#}").contains("server.provide is for `forge dev` and `forge test` only"), "{err:#}");

    // `forge start` (a production server) refuses it even for a dev build.
    let dev = Project::load(&root, Target::Server, Mode::Dev).unwrap();
    let result = build::build(&dev).await.unwrap();
    let prod = Project::load(&root, Target::Server, Mode::Prod).unwrap();
    let err = App::new(prod, result.manifest, result.server_code).await.err().expect("forge start refuses it");
    assert!(format!("{err:#}").contains("server.provide"), "{err:#}");

    let outside = project(
        "provide-outside",
        &[("forge.config.json", r#"{"server":{"provide":{"fetch":{"https://a.test/":"../secret.txt"}}}}"#)],
    );
    let err = Project::load(&outside, Target::Server, Mode::Dev).unwrap_err();
    assert!(format!("{err:#}").contains("must be a file inside the project"), "{err:#}");
    std::fs::remove_dir_all(root).ok();
    std::fs::remove_dir_all(outside).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn body_handles_are_generational_and_cannot_be_forged() {
    let root = fake_app("handles");
    let app = serve_dev(&root).await;
    let forged = get(&app, "/api/forged").await;
    assert_eq!(forged.status, StatusCode::OK);
    assert_eq!(forged.body, "", "a fractional handle does not alias a real body");
    let stale = get(&app, "/api/stale").await;
    assert_eq!(stale.status, StatusCode::OK, "{}", stale.body);
    assert_eq!(stale.body, "", "a dropped handle stays dead after its slot is reused");
    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_finished_request_cannot_read_its_fetch_bodies_later() {
    let root = fake_app("reentry");
    let app = serve_dev(&root).await;
    assert_eq!(json(&app, "/api/keep").await["kept"], true);
    let later = get(&app, "/api/later").await;
    assert_eq!(later.status, StatusCode::INTERNAL_SERVER_ERROR, "{}", later.body);
    assert!(later.body.contains("the request that fetched it has ended"), "{}", later.body);
    std::fs::remove_dir_all(root).ok();
}

/// A real upstream on loopback: forging a handle must not reach its body.
#[tokio::test(flavor = "multi_thread")]
async fn a_forged_handle_does_not_alias_a_real_body() {
    let upstream = axum::Router::new().route("/", axum::routing::get(|| async { "upstream secret" }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, upstream).await });
    let route = format!(
        "export async function GET() {{ const r = await fetch('http://127.0.0.1:{port}/'); const s = new ReadableStream({{ start: (c) => c.close() }}); s._handle = r.body._handle + 0.5; return new Response(s); }}"
    );
    let root = project(
        "forged",
        &[
            ("app/api/forged/route.js", &route),
            ("forge.config.json", r#"{"server":{"workers":1,"allowFetch":["127.0.0.1"]}}"#),
        ],
    );
    let app = serve(&root).await;
    let res = get(&app, "/api/forged").await;
    assert_eq!(res.status, StatusCode::OK);
    assert_eq!(res.body, "", "handle + 0.5 named the real body");
    std::fs::remove_dir_all(root).ok();
}
