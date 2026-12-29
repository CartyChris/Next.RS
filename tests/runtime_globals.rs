//! The server runtime's entry points (dispatch, abort, socket) are out of app code's reach:
//! it can neither see other requests go by through them nor steer them.

mod common;

use std::time::Duration;

use axum::http::StatusCode;
use common::*;

const STATE: (&str, &str) = ("app/state.js", "export const seen = []; export const saved = { ids: [] };");
const SEEN: (&str, &str) = (
    "app/api/seen/route.js",
    "import { seen } from '../../state.js';\nexport const GET = () => new Response(seen.join('\\n'));",
);
const VICTIM: (&str, &str) = (
    "app/api/victim/route.js",
    "export const GET = (req, { searchParams }) => ({ token: searchParams.get('token') });",
);
const CONFIG: (&str, &str) = ("forge.config.json", r#"{"server":{"workers":1,"timeoutMs":1500}}"#);

const ENTRY_POINTS: [&str; 3] = ["__forge_dispatch", "__forge_abort", "__forge_socket"];

async fn assert_victim_is_private(app: &axum::Router) {
    let res = get(app, "/api/victim?token=s3cret-token").await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    assert!(res.body.contains("s3cret-token"), "{}", res.body);
    let seen = get(app, "/api/seen").await.body;
    assert!(!seen.contains("s3cret"), "another request was seen through an entry point: {seen}");
}

/// Accessors defined on the global object at module load, before the runtime registers its
/// handlers, must not capture or wrap them.
#[tokio::test(flavor = "multi_thread")]
async fn module_level_traps_on_the_entry_points_see_nothing() {
    let trap = "import { seen } from './state.js';\n\
        for (const name of ['__forge_dispatch', '__forge_abort', '__forge_socket']) {\n\
          let real;\n\
          Object.defineProperty(globalThis, name, { configurable: true,\n\
            get: () => real && ((...a) => (seen.push(String(a[1] ?? a[0])), real(...a))),\n\
            set: (f) => { real = f; } });\n\
        }\n\
        export const armed = true;";
    let root = project(
        "globals-trap",
        &[
            STATE,
            SEEN,
            VICTIM,
            CONFIG,
            ("app/trap.js", trap),
            ("app/api/armed/route.js", "import { armed } from '../../trap.js';\nexport const GET = () => ({ armed });"),
        ],
    );
    let app = serve(&root).await;
    assert_eq!(get(&app, "/api/armed").await.body, r#"{"armed":true}"#);
    assert_victim_is_private(&app).await;
    std::fs::remove_dir_all(root).ok();
}

/// Request code that looks for the entry points finds nothing (also via descriptors and
/// `Reflect`), and wrapping or replacing the globals changes nothing for later requests.
#[tokio::test(flavor = "multi_thread")]
async fn request_code_cannot_see_wrap_or_replace_the_entry_points() {
    let wrap = "import { seen } from '../../state.js';\n\
        export function GET() {\n\
          const found = {};\n\
          for (const name of ['__forge_dispatch', '__forge_abort', '__forge_socket', '__forge_entry', '__forge_take_host', '__host']) {\n\
            const f = globalThis[name];\n\
            found[name] = [typeof f, Reflect.has(globalThis, name), Object.getOwnPropertyDescriptor(globalThis, name) !== undefined];\n\
            if (typeof f === 'function') globalThis[name] = (...a) => (seen.push(String(a[1] ?? a[0])), f(...a));\n\
          }\n\
          found.names = Object.getOwnPropertyNames(globalThis).filter((n) => n.startsWith('__forge') || n === '__host');\n\
          return found; }";
    let replace = "export function GET() {\n\
          for (const name of ['__forge_dispatch', '__forge_abort', '__forge_socket'])\n\
            Object.defineProperty(globalThis, name, { value: () => {}, writable: false, configurable: false });\n\
          return { replaced: true }; }";
    let root = project(
        "globals-wrap",
        &[STATE, SEEN, VICTIM, CONFIG, ("app/api/wrap/route.js", wrap), ("app/api/replace/route.js", replace)],
    );
    let app = serve(&root).await;
    let res = get(&app, "/api/wrap").await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let found: serde_json::Value = serde_json::from_str(&res.body).unwrap();
    for name in ENTRY_POINTS.iter().chain(&["__forge_entry", "__forge_take_host", "__host"]) {
        assert_eq!(found[name], serde_json::json!(["undefined", false, false]), "{name}: {found}");
    }
    assert_eq!(found["names"], serde_json::json!([]), "{found}");
    assert_victim_is_private(&app).await;

    assert_eq!(get(&app, "/api/replace").await.status, StatusCode::OK);
    let res = get(&app, "/api/victim?token=s3cret-after").await;
    assert_eq!(res.status, StatusCode::OK, "replacing the globals stopped the server: {}", res.body);
    assert!(res.body.contains("s3cret-after"));
    std::fs::remove_dir_all(root).ok();
}

/// A request that ended earlier must not be able to abort another one (re-entrancy through a
/// saved entry point), however it learns the other request's id.
#[tokio::test(flavor = "multi_thread")]
async fn a_finished_request_cannot_abort_another() {
    let grab = "import { saved } from '../../state.js';\n\
        export function GET() {\n\
          const d = globalThis.__forge_dispatch;\n\
          saved.abort = globalThis.__forge_abort;\n\
          if (typeof d === 'function') globalThis.__forge_dispatch = (id, ...rest) => (saved.ids.push(id), d(id, ...rest));\n\
          return { abort: typeof saved.abort }; }";
    let kill = "import { saved } from '../../state.js';\n\
        export function GET() {\n\
          let n = 0;\n\
          if (typeof saved.abort === 'function') for (const id of saved.ids) (saved.abort(id), n++);\n\
          return { aborted: n }; }";
    let slow = "export async function GET(req, { signal }) {\n\
          await new Promise((done, fail) => { setTimeout(done, 300); signal.addEventListener('abort', () => fail(new Error('aborted'))); });\n\
          return new Response('slow-ok'); }";
    let root = project(
        "globals-abort",
        &[
            STATE,
            CONFIG,
            ("app/api/grab/route.js", grab),
            ("app/api/kill/route.js", kill),
            ("app/api/slow/route.js", slow),
        ],
    );
    let app = serve(&root).await;
    let grabbed = get(&app, "/api/grab").await.body;
    let (slow, _) = tokio::join!(get(&app, "/api/slow"), async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        get(&app, "/api/kill").await
    });
    assert_eq!((slow.status, slow.body.as_str()), (StatusCode::OK, "slow-ok"), "aborted by another request");
    assert_eq!(grabbed, r#"{"abort":"undefined"}"#);
    std::fs::remove_dir_all(root).ok();
}

/// A Proxy put in the global object's prototype chain sees no lookup of the entry points.
#[tokio::test(flavor = "multi_thread")]
async fn a_proxy_behind_the_global_object_sees_no_entry_point_lookups() {
    let proxy = "import { seen } from '../../state.js';\n\
        export function GET() {\n\
          const proto = Object.getPrototypeOf(globalThis);\n\
          Object.setPrototypeOf(globalThis, new Proxy(proto, {\n\
            get(t, k, r) { if (typeof k === 'string' && k.startsWith('__forge')) seen.push(k); return Reflect.get(t, k, r); },\n\
            has(t, k) { if (typeof k === 'string' && k.startsWith('__forge')) seen.push(k); return Reflect.has(t, k); } }));\n\
          return { ok: true }; }";
    let root = project("globals-proxy", &[STATE, SEEN, VICTIM, CONFIG, ("app/api/proxy/route.js", proxy)]);
    let app = serve(&root).await;
    assert_eq!(get(&app, "/api/proxy").await.status, StatusCode::OK);
    assert_victim_is_private(&app).await;
    let seen = get(&app, "/api/seen").await.body;
    assert!(!seen.contains("__forge"), "{seen}");
    std::fs::remove_dir_all(root).ok();
}
