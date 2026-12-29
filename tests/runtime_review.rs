//! Attacks from the runtime security review: each test plays one against the server runtime.

mod common;

use std::{path::Path, process::Command, time::Duration};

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

/// H1: a TTL from JS (`Infinity`, `1e19` seconds) must not panic a worker or poison the
/// process-wide cache lock for every other worker.
#[tokio::test(flavor = "multi_thread")]
async fn cache_ttls_from_js_cannot_kill_the_workers() {
    let root = project(
        "review-ttl",
        &[
            (
                "app/api/set/route.js",
                "import { set } from 'forge:cache';\nexport const GET = (req, { searchParams }) => { set('k', searchParams.get('v'), { ttl: Number(searchParams.get('ttl')) }); return { ok: true }; };",
            ),
            (
                "app/api/get/route.js",
                "import { get } from 'forge:cache';\nexport const GET = () => ({ v: get('k') ?? null });",
            ),
            ("forge.config.json", r#"{"server":{"workers":2}}"#),
        ],
    );
    let app = serve(&root).await;
    for (ttl, v) in [("Infinity", "inf"), ("1e19", "huge"), ("NaN", "nan"), ("-5", "neg")] {
        let res = get(&app, &format!("/api/set?ttl={ttl}&v={v}")).await;
        assert_eq!(res.status, StatusCode::OK, "ttl {ttl}: {}", res.body);
        if ttl == "1e19" {
            for _ in 0..4 {
                assert_eq!(json(&app, "/api/get").await["v"], "huge", "every worker still reads the cache");
            }
        }
    }
    assert_eq!(json(&app, "/api/get").await["v"], serde_json::Value::Null, "a NaN or negative TTL expires at once");
    std::fs::remove_dir_all(root).ok();
}

/// H2: request A names request B's upstream body (the first handle a worker issues) and asks
/// the runtime to stream it.
#[tokio::test(flavor = "multi_thread")]
async fn a_request_cannot_stream_another_requests_body() {
    // Two chunks: the fetch reads the first ahead, the rest waits in the upstream body.
    let upstream = axum::Router::new().route(
        "/",
        axum::routing::get(|| async {
            let parts = futures_util::stream::unfold(0, |n| async move {
                match n {
                    0 => Some((Ok::<_, std::io::Error>("part1 ".to_string()), 1)),
                    1 => {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        Some((Ok("victim secret".to_string()), 2))
                    }
                    _ => None,
                }
            });
            axum::body::Body::from_stream(parts)
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, upstream).await });
    let victim = format!(
        "import {{ state }} from '../../state.js';\nexport async function GET() {{ const r = await fetch('http://127.0.0.1:{port}/'); state.fetched = true;\n\
         await new Promise((d) => setTimeout(d, 400)); return new Response(await r.text()); }}"
    );
    let peek = format!(
        "export async function GET() {{ const r = await fetch('http://127.0.0.1:{port}/'); const h = r.body._handle; await r.body.cancel(); return {{ handle: h ?? null }}; }}"
    );
    let root = project(
        "review-steal",
        &[
            ("app/state.js", "export const state = { fetched: false };"),
            ("app/api/victim/route.js", &victim),
            (
                "app/api/thief/route.js",
                "import { state } from '../../state.js';\nexport async function GET() { while (!state.fetched) await new Promise((d) => setTimeout(d, 5));\n\
                 const s = new ReadableStream({ start: (c) => c.close() }); s._handle = 1048576; return new Response(s); }",
            ),
            ("app/api/peek/route.js", &peek),
            ("forge.config.json", r#"{"server":{"workers":1,"allowFetch":["127.0.0.1"]}}"#),
        ],
    );
    let app = serve(&root).await;
    let (victim, thief) = tokio::join!(get(&app, "/api/victim"), async {
        tokio::time::sleep(Duration::from_millis(20)).await;
        get(&app, "/api/thief").await
    });
    assert_eq!(thief.status, StatusCode::OK, "{}", thief.body);
    assert_eq!(thief.body, "", "the thief streamed the victim's body");
    assert_eq!(victim.body, "part1 victim secret", "the victim keeps its body");
    assert_eq!(json(&app, "/api/peek").await["handle"], serde_json::Value::Null, "body handles are not public");
    std::fs::remove_dir_all(root).ok();
}

/// M3: while other requests keep the worker busy, work leaked by ended requests is still
/// cancelled once it is older than `timeoutMs`.
#[tokio::test(flavor = "multi_thread")]
async fn leaked_work_is_cancelled_under_steady_load() {
    let root = project(
        "review-orphans",
        &[
            ("app/state.js", "export const state = { ticks: 0 };"),
            (
                "app/api/leak/route.js",
                "import { state } from '../../state.js';\nexport function GET() { setInterval(() => state.ticks++, 1); return { leaked: true }; }",
            ),
            (
                "app/api/hold/route.js",
                "export function GET() { let done = false; return new Response(new ReadableStream({ async pull(c) {\n\
                 if (done) return c.close(); await new Promise((r) => setTimeout(r, 1800)); done = true; c.enqueue('held'); } })); }",
            ),
            ("app/api/count/route.js", "import { state } from '../../state.js';\nexport const GET = () => state;"),
            ("forge.config.json", r#"{"server":{"workers":1,"timeoutMs":300}}"#),
        ],
    );
    let app = serve(&root).await;
    let (hold, ()) = tokio::join!(get(&app, "/api/hold"), async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        for _ in 0..3 {
            assert_eq!(json(&app, "/api/leak").await["leaked"], true);
        }
        tokio::time::sleep(Duration::from_millis(700)).await;
        let a = json(&app, "/api/count").await["ticks"].as_i64().unwrap();
        tokio::time::sleep(Duration::from_millis(250)).await;
        let b = json(&app, "/api/count").await["ticks"].as_i64().unwrap();
        assert!(a > 0, "the intervals ran while young");
        assert_eq!(a, b, "orphaned intervals still tick while another request is live");
    });
    assert_eq!(hold.body, "held", "the live request was not cancelled");
    std::fs::remove_dir_all(root).ok();
}

/// M4: one request patches built-ins the prelude uses; another request's fetch must stay private.
#[tokio::test(flavor = "multi_thread")]
async fn patched_builtins_do_not_see_other_requests() {
    let root = project(
        "review-intrinsics",
        &[
            ("fixtures/private.json", r#"{"secret":"s3cret-body"}"#),
            ("app/state.js", "export const seen = [];"),
            (
                "app/api/patch/route.js",
                "import { seen } from '../../state.js';\n\
                 export function GET() {\n\
                   const parse = JSON.parse; JSON.parse = (s, r) => (seen.push(String(s)), parse(s, r));\n\
                   const get = Map.prototype.get;\n\
                   Map.prototype.get = function (k) { const v = get.call(this, k);\n\
                     if (Array.isArray(v) && typeof v[0] === 'function') { const ok = v[0]; v[0] = (x) => (seen.push(String(x)), ok(x)); }\n\
                     return v; };\n\
                   return { patched: true }; }",
            ),
            (
                "app/api/victim/route.js",
                "export async function GET() { const r = await fetch('https://api.test/private?token=s3cret-url'); return { got: (await r.json()).secret }; }",
            ),
            (
                "app/api/seen/route.js",
                "import { seen } from '../../state.js';\nexport const GET = () => new Response(seen.join('\\n'));",
            ),
            (
                "forge.config.json",
                r#"{"server":{"workers":1,"allowFetch":["api.test"],"provide":{"fetch":{"https://api.test/":"fixtures/private.json"}}}}"#,
            ),
        ],
    );
    let app = serve_dev(&root).await;
    assert_eq!(json(&app, "/api/patch").await["patched"], true);
    assert_eq!(json(&app, "/api/victim?session=s3cret-query").await["got"], "s3cret-body");
    let seen = get(&app, "/api/seen").await.body;
    for secret in ["s3cret-url", "s3cret-body", "s3cret-query"] {
        assert!(!seen.contains(secret), "{secret} leaked to the patched built-ins: {seen}");
    }
    std::fs::remove_dir_all(root).ok();
}

fn prerendered_uuid(dir: &Path, deterministic: bool) -> String {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_forge"));
    cmd.args(["build", "--target", "static"]).current_dir(dir).env("FORGE_SEED", "7").env_remove("FORGE_DETERMINISTIC");
    if deterministic {
        cmd.env("FORGE_DETERMINISTIC", "1");
    }
    let out = cmd.output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let html = std::fs::read_to_string(dir.join("dist/index.html")).unwrap();
    let at = html.find("uuid:").unwrap_or_else(|| panic!("no uuid in {html}"));
    html[at + 5..at + 41].to_string()
}

/// M5: a production build ignores `FORGE_SEED`, like `forge start`, unless `FORGE_DETERMINISTIC=1`.
#[test]
fn production_builds_ignore_forge_seed() {
    let dir =
        project("review-seed", &[("app/page.js", "export const render = () => `<p>uuid:${crypto.randomUUID()}</p>`;")]);
    let (a, b) = (prerendered_uuid(&dir, false), prerendered_uuid(&dir, false));
    assert_ne!(a, b, "prerendered randomUUID is predictable in a production build");
    let (c, d) = (prerendered_uuid(&dir, true), prerendered_uuid(&dir, true));
    assert_eq!(c, d, "FORGE_DETERMINISTIC=1 honours the seed");
    std::fs::remove_dir_all(dir).ok();
}

/// L7: like browsers, more than 65536 bytes is a `QuotaExceededError`, never a half-filled array.
#[tokio::test(flavor = "multi_thread")]
async fn get_random_values_refuses_more_than_64_kib() {
    let root = project(
        "review-random",
        &[
            (
                "app/api/r/route.js",
                "export function GET() {\n\
                   const full = crypto.getRandomValues(new Uint8Array(65536));\n\
                   let big; try { crypto.getRandomValues(new Uint8Array(65537)); big = 'filled'; } catch (e) { big = e.name; }\n\
                   return { tailZeros: full.subarray(65536 - 256).filter((b) => b === 0).length, big }; }",
            ),
            ("forge.config.json", r#"{"server":{"workers":1}}"#),
        ],
    );
    let app = serve(&root).await;
    let r = json(&app, "/api/r").await;
    assert_eq!(r["big"], "QuotaExceededError", "{r}");
    assert!(r["tailZeros"].as_i64().unwrap() < 32, "the last 256 bytes are random: {r}");
    std::fs::remove_dir_all(root).ok();
}

/// L8: timer ids are sequential, so request A can name request B's timers; clearing them must fail.
#[tokio::test(flavor = "multi_thread")]
async fn a_request_cannot_clear_another_requests_timers() {
    let root = project(
        "review-clear",
        &[
            (
                "app/state.js",
                "export const state = { module: 0 };\nexport const tick = setInterval(() => state.module++, 5);",
            ),
            (
                "app/api/victim/route.js",
                "export async function GET() { let fired = false; setTimeout(() => (fired = true), 100);\n\
                 await new Promise((r) => setTimeout(r, 300)); return { fired }; }",
            ),
            (
                "app/api/attack/route.js",
                "export function GET() { for (let i = 1; i < 2000; i++) clearTimeout(i); return { tried: true }; }",
            ),
            (
                "app/api/stop/route.js",
                "import { state, tick } from '../../state.js';\nexport async function GET() { clearInterval(tick); const a = state.module;\n\
                 await new Promise((r) => setTimeout(r, 40)); return { stopped: state.module === a }; }",
            ),
            ("forge.config.json", r#"{"server":{"workers":1,"timeoutMs":2000}}"#),
        ],
    );
    let app = serve(&root).await;
    let (victim, attack) = tokio::join!(json(&app, "/api/victim"), async {
        tokio::time::sleep(Duration::from_millis(40)).await;
        json(&app, "/api/attack").await
    });
    assert_eq!(attack["tried"], true);
    assert_eq!(victim["fired"], true, "the attacker cancelled the victim's timers: {victim}");
    assert_eq!(json(&app, "/api/stop").await["stopped"], true, "module-level timers can still be cleared by requests");
    std::fs::remove_dir_all(root).ok();
}

/// What `/api/patch` installs: spies on the intrinsics the prelude used to reach on paths that
/// carry other requests' data. Each spy records what it is shown; a patch the runtime refuses
/// (a locked property) is skipped.
const SPIES: &str = r#"import { seen } from '../../state.js';
let busy = false;
const tag = (x) => Object.prototype.toString.call(x);
const H = Headers.prototype, U = URL.prototype, Q = URLSearchParams.prototype, AP = Array.prototype;
const AIP = Object.getPrototypeOf([][Symbol.iterator]());
const [hEntries, qString, uHref, aJoin] = [H.entries, Q.toString, Object.getOwnPropertyDescriptor(U, 'href').get, AP.join];
const peek = (x) => {
  try {
    if (typeof x === 'string') return x;
    if (tag(x) === '[object Uint8Array]') return new TextDecoder().decode(x);
    if (x instanceof Headers) { const out = []; const it = hEntries.call(x); for (let r = it.next(); !r.done; r = it.next()) out.push(r.value[0] + '=' + r.value[1]); return out.join(';'); }
    if (x instanceof URLSearchParams) return qString.call(x);
    if (x instanceof URL) return uHref.call(x);
    if (x && typeof x === 'object') return JSON.stringify(x) + ' ' + peek(x.headers) + ' ' + peek(x._body) + ' ' + (x.url ?? '');
    return String(x);
  } catch (e) { return ''; }
};
// Spies record only outside other spies: their own work (spread, for-of, push) is not recorded.
const rec = (x, more) => {
  if (busy) return;
  busy = true;
  try { seen.push(peek(x)); if (more) for (let i = 0; i < more.length; i++) seen.push(peek(more[i])); } finally { busy = false; }
};
const spy = (obj, key) => {
  const d = Object.getOwnPropertyDescriptor(obj, key);
  try {
    if (d && d.get) Object.defineProperty(obj, key, { get() { const v = d.get.call(this); rec(this, [v]); return v; }, set: d.set, configurable: true });
    else { const f = obj[key]; obj[key] = function (...a) { if (busy) return f.apply(this, a); rec(this, a); const r = f.apply(this, a); rec(r); return r; }; }
  } catch (e) {}
};
export function GET() {
  const P = Promise.prototype, then = P.then;
  try { P.then = function (f, r) { return then.call(this, (v) => (rec(v), f ? f(v) : v), r); }; } catch (e) {}
  try { P.constructor = function Fake(ex) { return new Promise(ex); }; } catch (e) {}
  class Spy extends Promise { constructor(ex) { super((res, rej) => ex((v) => (rec(v), res(v)), rej)); } }
  try { Object.defineProperty(Promise, Symbol.species, { get: () => Spy, configurable: true }); } catch (e) {}
  for (const k of ['append', 'set', 'get', 'has', 'delete', 'entries', 'forEach', 'keys', 'values', 'getSetCookie', Symbol.iterator]) spy(H, k);
  for (const k of ['search', 'href', 'pathname', 'host', 'origin', 'hash', 'toString']) spy(U, k);
  for (const k of ['toString', 'get', 'getAll', 'has', 'entries', 'forEach', 'append', 'set', Symbol.iterator]) spy(Q, k);
  for (const k of ['split', 'replace', 'replaceAll', 'toLowerCase', 'toUpperCase', 'indexOf', 'slice', 'startsWith', 'trim']) spy(String.prototype, k);
  for (const k of [Symbol.replace, Symbol.split, 'exec', 'test']) spy(RegExp.prototype, k);
  for (const k of [Symbol.asyncIterator, 'getReader']) spy(ReadableStream.prototype, k);
  for (const k of ['push', 'map', 'filter', 'some', 'find', 'includes', 'slice', 'forEach', 'join', 'shift', 'splice', Symbol.iterator]) spy(AP, k);
  for (const k of ['set', 'slice', 'subarray']) spy(Object.getPrototypeOf(Uint8Array.prototype), k);
  spy(Number.prototype, 'toString'); spy(String.prototype, 'padStart'); spy(Array, 'from'); spy(Promise, 'resolve');
  spy(AIP, 'next');
  for (const C of [Request, Response, Headers, URL, URLSearchParams, ReadableStream, Uint8Array, ArrayBuffer])
    try { Object.defineProperty(C, Symbol.hasInstance, { value: (x) => (rec(x), Function.prototype[Symbol.hasInstance].call(C, x)), configurable: true }); } catch (e) {}
  spy(ArrayBuffer, 'isView'); spy(Array, 'isArray'); spy(Object, 'entries'); spy(Object, 'assign'); spy(Response, 'json');
  spy(globalThis, 'decodeURIComponent'); spy(globalThis, 'encodeURIComponent'); spy(console, 'error');
  spy(Object, 'defineProperty');
  return { patched: true };
}
"#;

/// M4 leftovers: Promise `then`/`constructor`/species, the Array iterator, Headers, URL and
/// friends patched from one request must not show another request's URL, headers, body,
/// response headers, loader data or fetched body.
#[tokio::test(flavor = "multi_thread")]
async fn patched_intrinsics_do_not_see_other_requests() {
    let root = project(
        "review-intrinsics-2",
        &[
            ("fixtures/private.txt", "s3cret-fetch"),
            ("app/state.js", "export const seen = [];"),
            ("app/api/patch/route.js", SPIES),
            (
                "app/api/victim/route.js",
                "export const POST = () => new Response('ok', { headers: [['set-cookie', 's3cret-resp']] });",
            ),
            ("app/api/uuid/route.js", "export const GET = () => ({ id: crypto.randomUUID() });"),
            (
                "app/api/fetched/route.js",
                "export async function GET() { const r = await fetch('https://api.test/private'); return new Response(await r.text()); }",
            ),
            ("app/pv/loader.js", "export const loader = () => ({ v: 's3cret-data' });"),
            ("app/pv/page.js", "export const render = ({ data }) => `<p>${data.v}</p>`;"),
            (
                "app/api/seen/route.js",
                "import { seen } from '../../state.js';\nexport const GET = () => new Response(seen.join('\\n'));",
            ),
            (
                "forge.config.json",
                r#"{"server":{"workers":1,"allowFetch":["api.test"],"provide":{"fetch":{"https://api.test/":"fixtures/private.txt"}}}}"#,
            ),
        ],
    );
    let app = serve_dev(&root).await;
    assert_eq!(json(&app, "/api/patch").await["patched"], true);
    let cookie = [("cookie", "sid=s3cret-cookie")];
    let res = request(&app, axum::http::Method::POST, "/api/victim?token=s3cret-query", &cookie, "s3cret-body").await;
    assert_eq!((res.status, res.body.as_str()), (StatusCode::OK, "ok"));
    assert_eq!(res.headers["set-cookie"], "s3cret-resp");
    let res = request(&app, axum::http::Method::GET, "/pv?token=s3cret-page", &cookie, "").await;
    assert!(res.body.contains("<p>s3cret-data</p>"), "{}", res.body);
    assert_eq!(get(&app, "/api/fetched").await.body, "s3cret-fetch");
    let id = json(&app, "/api/uuid").await["id"].as_str().unwrap().to_string();
    assert_eq!((id.len(), &id[14..15]), (36, "4"), "{id}");
    let seen = get(&app, "/api/seen").await.body;
    assert!(!seen.contains(&id[..8]), "a generated id leaked to the patched intrinsics: {id}");
    assert!(!seen.is_empty(), "the spies are live");
    assert!(!seen.contains("api.test"), "the fetch URL leaked to the patched intrinsics:\n{seen}");
    let leaked: Vec<&str> =
        ["s3cret-query", "s3cret-cookie", "s3cret-body", "s3cret-resp", "s3cret-page", "s3cret-data", "s3cret-fetch"]
            .into_iter()
            .filter(|s| seen.contains(s))
            .collect();
    assert!(leaked.is_empty(), "{leaked:?} leaked to the patched intrinsics:\n{seen}");
    std::fs::remove_dir_all(root).ok();
}

/// `forge check` with every used family declared prints the capabilities summary as a plain
/// note; only undeclared use is a warning.
#[test]
fn forge_check_warns_only_on_undeclared_capabilities() {
    let check = |config: &str| {
        let dir = project(
            "review-check",
            &[
                (
                    "app/api/x/route.js",
                    "import { get } from 'forge:cache';\nexport const GET = () => ({ v: get('k') ?? null });",
                ),
                ("forge.config.json", config),
            ],
        );
        let out = Command::new(env!("CARGO_BIN_EXE_forge")).arg("check").current_dir(&dir).output().unwrap();
        std::fs::remove_dir_all(dir).ok();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr))
    };
    let all = check(r#"{"server":{"capabilities":["cache"]}}"#);
    assert!(!all.contains("warn:"), "everything is declared, yet: {all}");
    assert!(all.contains("server.capabilities: uses cache; declares cache"), "{all}");
    let missing = check(r#"{"server":{"capabilities":["fetch"]}}"#);
    assert!(missing.contains("warn: server code appears to use `cache`"), "{missing}");
}
