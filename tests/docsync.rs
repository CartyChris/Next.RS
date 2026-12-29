//! End-to-end test of ui-showcase's document API (`app/api/docs`): demo-auth sessions,
//! If-Match concurrency, validation, version migration, and what survives a restart.

mod common;

use axum::http::{Method, StatusCode};
use common::*;
use serde_json::{Value, json};

const PASSCODE: &str = "open-sesame-42";
const TOKEN: &str = "server-only-token-7f3a";

/// The example, with `server.env` listing the two variables and a `.env` holding them.
fn showcase() -> std::path::PathBuf {
    let root = example("ui-showcase");
    let path = root.join("forge.config.json");
    let mut config: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    config["server"] = json!({ "env": ["DOC_API_TOKEN", "DOC_PASSCODE"] });
    std::fs::write(&path, config.to_string()).unwrap();
    std::fs::write(root.join(".env"), format!("DOC_API_TOKEN={TOKEN}\nDOC_PASSCODE={PASSCODE}\n")).unwrap();
    root
}

async fn session(app: &axum::Router, passcode: &str) -> Res {
    let body = json!({ "passcode": passcode }).to_string();
    request(app, Method::POST, "/api/docs/session", &[("content-type", "application/json")], &body).await
}

/// `forge_docs=<token>` from a successful session's Set-Cookie.
async fn sign_in(app: &axum::Router) -> String {
    let res = session(app, PASSCODE).await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    let set = res.headers["set-cookie"].to_str().unwrap().to_string();
    for attr in ["HttpOnly", "SameSite=Strict", "Path=/api/docs", "Max-Age=1800"] {
        assert!(set.contains(attr), "{attr} missing in {set}");
    }
    assert!(!set.contains(TOKEN) && !res.body.contains(TOKEN), "the API token never reaches the client");
    set.split(';').next().unwrap().to_string()
}

async fn put(app: &axum::Router, cookie: &str, id: &str, if_match: Option<&str>, body: &str) -> Res {
    let mut headers = vec![("content-type", "application/json"), ("cookie", cookie)];
    if let Some(etag) = if_match {
        headers.push(("if-match", etag));
    }
    request(app, Method::PUT, &format!("/api/docs/{id}"), &headers, body).await
}

async fn get_doc(app: &axum::Router, cookie: &str, id: &str) -> Res {
    request(app, Method::GET, &format!("/api/docs/{id}"), &[("cookie", cookie)], "").await
}

fn envelope(v: u32, data: Value) -> String {
    json!({ "$forge": "doc", "v": v, "data": data }).to_string()
}

fn body(res: &Res) -> Value {
    serde_json::from_str(&res.body).unwrap_or_else(|e| panic!("{e}: {}", res.body))
}

fn relay(scheme: &str, look: &str) -> Value {
    json!({ "scheme": scheme, "playground": { "look": look, "accent": "", "custom": "", "radius": "", "density": "" } })
}

#[tokio::test(flavor = "multi_thread")]
async fn document_api_sessions_conflicts_and_migration() {
    let root = showcase();
    let app = serve(&root).await;

    // Auth: no session, wrong passcode, a forged cookie, a wrong bearer token.
    assert_eq!(get(&app, "/api/docs/relay").await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(session(&app, "nope").await.status, StatusCode::UNAUTHORIZED);
    assert!(session(&app, "nope").await.headers.get("set-cookie").is_none());
    let forged = format!("forge_docs={}", "a".repeat(64));
    assert_eq!(get_doc(&app, &forged, "relay").await.status, StatusCode::UNAUTHORIZED);
    let wrong_bearer = request(&app, Method::GET, "/api/docs/relay", &[("authorization", "Bearer nope")], "").await;
    assert_eq!(wrong_bearer.status, StatusCode::UNAUTHORIZED);
    let not_json = request(&app, Method::POST, "/api/docs/session", &[("content-type", "text/plain")], PASSCODE).await;
    assert_eq!(not_json.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);

    let alice = sign_in(&app).await;
    let bob = sign_in(&app).await;
    assert_ne!(alice, bob);

    // Round trip.
    assert_eq!(get_doc(&app, &alice, "relay").await.status, StatusCode::NOT_FOUND);
    let created = put(&app, &alice, "relay", None, &envelope(1, relay("dark", "forge"))).await;
    assert_eq!(created.status, StatusCode::OK, "{}", created.body);
    let e1 = body(&created)["etag"].as_str().unwrap().to_string();
    assert_eq!(created.headers["etag"].to_str().unwrap(), e1);
    let read = get_doc(&app, &bob, "relay").await;
    assert_eq!(read.status, StatusCode::OK);
    assert_eq!(read.headers["cache-control"], "no-store");
    assert_eq!(body(&read), json!({ "v": 1, "data": relay("dark", "forge"), "etag": e1 }));

    // If-Match: current etag wins; a stale or missing one gets 412 with the server's copy.
    let updated = put(&app, &alice, "relay", Some(&e1), &envelope(1, relay("light", "arcade"))).await;
    assert_eq!(updated.status, StatusCode::OK);
    let e2 = body(&updated)["etag"].as_str().unwrap().to_string();
    assert_ne!(e1, e2);
    for stale in [Some(e1.as_str()), None] {
        let conflict = put(&app, &bob, "relay", stale, &envelope(1, relay("dark", "rust-glass"))).await;
        assert_eq!(conflict.status, StatusCode::PRECONDITION_FAILED);
        let copy = body(&conflict);
        assert_eq!(copy["data"], relay("light", "arcade"));
        assert_eq!(copy["etag"], e2.as_str());
        assert_eq!(copy["v"], 1);
    }

    // Two clients edit concurrently from the same etag: exactly one wins.
    let (mine, theirs) = (envelope(1, relay("dark", "a")), envelope(1, relay("dark", "b")));
    let (a, b) =
        tokio::join!(put(&app, &alice, "relay", Some(&e2), &mine), put(&app, &bob, "relay", Some(&e2), &theirs),);
    let mut statuses = [a.status.as_u16(), b.status.as_u16()];
    statuses.sort();
    assert_eq!(statuses, [200, 412]);

    // Validation at the boundary.
    let big = envelope(1, json!({ "blob": "x".repeat(300 * 1024) }));
    assert_eq!(put(&app, &alice, "big", None, &big).await.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(
        put(&app, &alice, "newer", None, &envelope(2, json!({}))).await.status,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(put(&app, &alice, "bare", None, r#"{"scheme":"dark"}"#).await.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(put(&app, &alice, "junk", None, "{not json").await.status, StatusCode::BAD_REQUEST);
    assert_eq!(put(&app, &alice, "Bad_ID", None, &envelope(1, json!({}))).await.status, StatusCode::BAD_REQUEST);
    let plain = request(&app, Method::PUT, "/api/docs/relay", &[("cookie", &alice)], &envelope(1, json!({}))).await;
    assert_eq!(plain.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // An older version is stored as sent and upgraded on every read.
    let legacy = put(&app, &alice, "legacy", None, &envelope(0, json!({ "theme": "dark" }))).await;
    assert_eq!(legacy.status, StatusCode::OK);
    let upgraded = body(&get_doc(&app, &alice, "legacy").await);
    assert_eq!(upgraded["v"], 1);
    assert_eq!(upgraded["data"], relay("dark", "forge"));

    // Scripts can use the server-side token instead of a session.
    let bearer = format!("Bearer {TOKEN}");
    let scripted = request(&app, Method::GET, "/api/docs/legacy", &[("authorization", &bearer)], "").await;
    assert_eq!(scripted.status, StatusCode::OK);

    // Restart: storage is forge:cache (in memory), so documents and sessions are gone.
    let restarted = serve(&root).await;
    assert_eq!(get_doc(&restarted, &alice, "relay").await.status, StatusCode::UNAUTHORIZED);
    let carol = sign_in(&restarted).await;
    assert_eq!(get_doc(&restarted, &carol, "relay").await.status, StatusCode::NOT_FOUND, "in-memory store");
    // A client still holding an etag from before the restart recreates the document.
    let recreated = put(&restarted, &carol, "relay", Some(&e2), &envelope(1, relay("light", "forge"))).await;
    assert_eq!(recreated.status, StatusCode::OK);

    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn document_api_is_off_without_configuration() {
    let root = example("ui-showcase");
    let app = serve(&root).await;
    assert_eq!(get(&app, "/api/docs/relay").await.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(session(&app, PASSCODE).await.status, StatusCode::SERVICE_UNAVAILABLE);
    std::fs::remove_dir_all(root).ok();
}

/// A client bound to one loopback address, so the server sees it as its own peer.
fn peer(ip: &str) -> reqwest::Client {
    reqwest::Client::builder().local_address(ip.parse::<std::net::IpAddr>().unwrap()).build().unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn guessing_brakes_only_the_guessing_client() {
    let root = showcase();
    let base = listen(&root).await;
    let url = format!("{base}/api/docs/session");
    let try_passcode = |client: reqwest::Client, passcode: &'static str, forwarded: String| {
        let url = url.clone();
        async move {
            client
                .post(url)
                .header("content-type", "application/json")
                .header("x-forwarded-for", forwarded)
                .body(json!({ "passcode": passcode }).to_string())
                .send()
                .await
                .unwrap()
                .status()
        }
    };
    let (mallory, alice) = (peer("127.0.0.2"), peer("127.0.0.1"));
    for i in 0..20 {
        // A spoofed x-forwarded-for changes nothing: the brake keys on the TCP peer.
        assert_eq!(try_passcode(mallory.clone(), "nope", format!("198.51.100.{i}")).await, 401);
    }
    assert_eq!(try_passcode(mallory.clone(), "nope", "198.51.100.99".into()).await, 429);
    assert_eq!(try_passcode(mallory.clone(), PASSCODE, "198.51.100.98".into()).await, 429, "braked even when right");
    assert_eq!(try_passcode(alice.clone(), PASSCODE, "127.0.0.2".into()).await, 200, "others can still sign in");

    // Wrong bearer tokens count the same way.
    let doc = format!("{base}/api/docs/relay");
    let bearer = |client: &reqwest::Client, token: &str| client.get(&doc).bearer_auth(token).send();
    let eve = peer("127.0.0.3");
    for _ in 0..20 {
        assert_eq!(bearer(&eve, "nope").await.unwrap().status(), 401);
    }
    assert_eq!(bearer(&eve, "nope").await.unwrap().status(), 429);
    assert_eq!(bearer(&eve, TOKEN).await.unwrap().status(), 429);
    assert_eq!(bearer(&alice, TOKEN).await.unwrap().status(), 404, "alice's token still works (no such doc yet)");
    std::fs::remove_dir_all(root).ok();
}
